// services/followupDigestService.js
//
/**
 * Follow-ups F3 — the daily digest (ref/FOLLOWUPS_DESIGN.md §6 "Digest", §13 F3).
 *
 * One tick (`runTick`, driven every 5 minutes by the followup_digest recurring
 * job) sends each person whose time has come their own follow-ups email, once
 * per office day. This header is the contract.
 *
 * WHO IS DUE at instant T (`dueAt`): users.followup_digest_on = 1, an email
 * (users.email — the address the task reminder mail uses), and active staff
 * (STAFF_WHERE: user_auth 'authorized%', a role, not the automation role, not
 * user 0 — a disabled login keeps its switch and email) whose roles hold
 * followups.view (rowCan — someone who cannot open the page gets no digest and
 * no ledger row, as non-staff); no ledger row today
 * that is finished (read BEFORE any calendar lookup, so Hebcal is asked only
 * for people still to send); the office-local
 * date of T is one of their days (users.followup_digest_days, NULL = the firm
 * default followup_digest_default_days); their slot — that date at their time
 * (users.followup_digest_time, NULL = followup_digest_default_time), in
 * the firm's zone (lib/firmTime.js) — has come (slot ≤ T; the rest of the office day still
 * counts, so a late tick still sends; after midnight that day is gone); and the
 * office is open AT THE SLOT AND AT T (`officeOpenAt`): nothing is ever sent
 * while the office is closed — not a late tick, not a retry, not a catch-up
 * after an outage. A person whose slot came while the office is closed (at the
 * slot or now) loses that day, recorded as a 'closed' row (error
 * 'office_closed'; a retryable 'failed' row becomes 'closed' and alerts). A
 * slot in the skipped spring
 * hour moves forward (Luxon: 02:30 → 03:30 EDT); in the repeated autumn hour
 * Luxon resolves the time by the offset in force when it is asked — its first
 * occurrence (01:30 EDT) while the clock is still on daylight time, its second
 * (01:30 EST) once it has changed — and the ledger's one-row-per-day makes any
 * repeat a no-op.
 *
 * OFFICE OPEN (`officeOpenAt`) is calendarService's firm-zone slot rule
 * (isSlotRestricted, the one nextBusinessDay uses) over the firm's own closed
 * days: all of the closed day, and the evening before one from its stored
 * sunset, or the rule's fixed hour where none is stored. When the
 * days cannot be known (CLOSED_DAYS_UNKNOWN) the tick throws: nothing is sent
 * or recorded, and the next tick asks again.
 *
 * ONCE PER PERSON PER DAY — the ledger `followup_digests`, UNIQUE (user_id,
 * digest_date). A tick CLAIMS a row (INSERT state 'claimed') before it reads
 * or sends anything; a duplicate key means another tick (an overlapping run, a
 * Cloud Tasks redelivery) owns it, and this one skips. Then:
 *   nothing to show  → 'empty' (no mail)
 *   sent             → 'sent', sent_at, as_of, shown
 *   failed BEFORE any provider call (`preSend`: building the list, emailService's
 *                      validation / lookup / fences / credential load, the gmail
 *                      adapter's checks up to its access token — PRE_SEND, pinned
 *                      to the source by tests) → 'failed' + an error CODE (never a
 *                      message: a provider's text can carry an address); a later
 *                      tick that day re-claims it by a conditional UPDATE
 *                      (attempts < 3); the third failure alerts
 *   any other send failure → 'unsure', terminal for the day: the provider may have
 *                      the mail (a timeout after the hand-over), so ONE attempt is
 *                      all it gets; claim() never re-takes it; it alerts
 *   office closed    → 'closed' (above)
 *   the process died → the row stays 'claimed' and is NEVER re-sent — the mail
 *                      may have gone. After 15 minutes the next tick raises
 *                      ONE alert for it (alerted_at, set by a conditional
 *                      UPDATE: once per row, so once per person per day,
 *                      whatever the process remembers). Severity by the
 *                      convention: warning the first time for that person in
 *                      7 days, error when it repeats.
 *   `shown` holds item ids per group, ids only — "what did the digest show" —
 *   the folded Still-open items under `open_folded` {count, ids} (F3c), the items
 *   expiry closed under `expired` {count, ids} (T5), and,
 *   when buttons were minted, `buttons`: { "<item id>": <cta_links.id> }.
 *   Every terminal failure ('failed' at 3 attempts, 'unsure', a failed row closed
 *   by the office) raises ONE alert per row (alerted_at by a conditional UPDATE;
 *   dedup followup_digest_failed:<id>): error when the cause is not transient
 *   (a missing credential, a refused setting) or the person had an alert in the
 *   last 7 days, else warning. The message names the user id and the date only.
 *
 * CONTENT comes ONLY from F4's shared read model (services/followupListService),
 * so the page and the mail cannot disagree. Every item string is outsider
 * content (or a model's reading of it) and is escaped. LINKS carry ids only:
 * the page (PAGE_PATH) and each item (PAGE_PATH + ITEM_SUFFIX + id, in the
 * item's action row — the row the Done / Snooze buttons will join); a contact
 * party's name opens the contact file and the matter the case file, through
 * lib/shellLinks (the shell's ?files= form, which verifies id and type). An
 * id that does not have the shell's shape gets no link, never the legacy
 * search form. A party that is not a contact keeps its link to the item.
 * The plain-text part carries the item link only.
 *
 * STILL OPEN IS SHORT (F3c, Fred 2026-12-11): an item of the Still-open section is
 * listed in full only when it has been open followup_digest_open_days days or
 * less (the read model's days_open, firm-local; blank = OPEN_DAYS_DEFAULT, 0 =
 * list everything), or its category is client, lead, court_trustee or counsel
 * (ALWAYS_LISTED, any age), or it is not triaged yet. The rest fold
 * into ONE line at the section's end — "N older follow-ups are still open" —
 * linking to the page; they get no buttons and are recorded in shown under
 * `open_folded` (ids only), which followup_digest_action does not accept. Due
 * soon, New and the unknown-callers line are never folded. The text part mirrors it.
 *
 * WHAT EXPIRY CLOSED (T5 part 2): one line after the unknown callers — "N unknown callers who
 * left no message were closed after D days without calling again — they are in the Dropped view
 * of the Follow-ups page" — counting the items services/followupExpiryService.js closed since
 * `since` (the person's last sent digest) up to this digest's own as_of, theirs plus unowned,
 * still closed by it and not restored (followupListService.expiredSince; D only when every close
 * was made with the same number). Each close is counted in exactly one digest.
 * Counts only, no buttons, never a number or a name; recorded in shown under `expired` (ids
 * only), which followup_digest_action does not accept. A digest whose only line it is still
 * goes out (Fred: "so things dont just vanish") — its greeting says nobody is waiting, and it has
 * no intro. The text part mirrors it.
 *
 * BUTTONS (F3b): under each listed item, Done / Snooze 2 days / Not needed, in
 * the same action row. ONE CTA per item (lib/ctaLinks + services/ctaService
 * mintCta, the way lib/alerting mints: mint_source 'su' as the active SU,
 * protection 'none', mode 'once' — the first choice spends the link — expiry
 * BUTTON_TIMEOUT), its three options running the internal function
 * followup_digest_action with every param frozen: item, action, the
 * recipient (for_user), this digest's ledger id and the item's
 * last_inbound_at as read (an item without one gets no buttons; the CTA's
 * name is buttonName(item, digest) — the action finds its click by it, see
 * lib/internal_functions/followupDigest.js). The email links GET the CTA's confirm page, which
 * never acts (a mail scanner's prefetch changes nothing); its POST acts. The
 * landing and confirm pages show that item's email line (who, channels, age,
 * want, matter — lineParts, frozen at mint in context_html, every part escaped)
 * and the result page the same line above the action's sentence (the option's
 * result_template, TEXT the CTA escapes; an item's own "[[" is broken up so it
 * never reads as a token) — F3c, Fred 2026-12-11: the clicker must see which
 * item. Whoever holds a link got it from the mail, which carries the same line.
 * BUTTON_PROMPT (the digest's date) names no item: a spent or expired link's
 * page shows only it, and so does the JSON descriptor.
 * Minting runs after the claim and the read, before render → send → finish,
 * and `shown` — with `buttons`, each item's minted cta_links id, the one link
 * row followup_digest_action accepts for it — is written on the still-claimed
 * row BEFORE the send (a DB error there is pre-send: 'failed', retried) (a button
 * acts only on an item its row lists: a row stuck 'claimed' after a send keeps
 * working buttons, one that died before its send accepts none; a retry's
 * re-claim clears the last attempt's shown);
 * each mint is its own try, so a failed mint costs that line its buttons and
 * nothing else — never the digest, the ledger states or the one-attempt
 * rule. No active SU, or any failed mint: ONE alert per person per day
 * (followup_digest_buttons; warning, error when that person had one in the
 * last 7 days). A crash between mint and send leaves unmailed cta_links rows
 * that expire unused. Switch followup_digest_buttons (on unless '0', no seed):
 * off renders no buttons and mints nothing. The dry render never mints: its
 * buttons carry ctaLinks.PLACEHOLDER_TOKEN. The plain-text part has none.
 *
 * SWITCHES: app_settings followup_digest_enabled (on unless '0'; read fresh
 * every tick — never the 60 s config cache) and each person's own switch. A
 * bad setting stops the tick with ONE error alert a day (followup_digest_config).
 * The sender is email_automations: the follow-ups sweep treats that address as
 * the firm's own, so a delivered digest never opens or closes an item.
 */
'use strict';

const { DateTime } = require('luxon');
const { NAME_COLS, goesBy } = require('../lib/staffName');

const DAYS = Object.freeze(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
/** The Follow-ups page, relative to the app origin — the ONE place the link is spelled (F4 owns the page). */
const PAGE_PATH = '/?open=tabFollowups';
/** One item: PAGE_PATH + ITEM_SUFFIX + id (the shell's open= deep link; F4's page). */
const ITEM_SUFFIX = '~item-';
const MAX_ATTEMPTS = 3;
const STUCK_MIN = 15;
const FIRST_DIGEST_NEW_H = 24;   // a person's first digest: "new" = opened in the last 24 h
const STATES = Object.freeze(['claimed', 'sent', 'failed', 'empty', 'unsure', 'closed']);
/** Active staff (the commsSummarizeSweep STAFF_WHERE idiom) and never the automations user. */
// An AI user counts only when its row says "show as staff" (lib/userKind.js shownSql).
const STAFF_WHERE = "user_auth LIKE 'authorized%' AND roles <> '' AND FIND_IN_SET('automation', roles) = 0 AND `user` <> 0"
  + ` AND ${require('../lib/userKind').shownSql()}`;
/** A users row's capability (lib/capabilities can(), judged on the row's roles SET as a staff JWT would carry it). */
function rowCan(row, cap) {
  const { can } = require('../lib/capabilities');   // lazy require (convention)
  const roles = String((row && row.roles) || '').split(',').map((r) => r.trim()).filter(Boolean);
  return can({ type: 'jwt', roles }, cap);
}
/** The last slot a 5-minute tick can still reach on its own date. */
const GRID_LAST_MIN = 23 * 60 + 50;
const CONFIG_KEYS = Object.freeze(['followup_digest_enabled', 'followup_digest_subject',
  'followup_digest_default_days', 'followup_digest_default_time', 'followup_digest_open_days']);
/** F3c: Still open lists an item in full up to this many days open (blank setting); 0 = list everything. */
const OPEN_DAYS_DEFAULT = 3;
/**
 * Categories always listed in full in Still open, whatever their age — the four that rank first
 * (CATEGORY_RANK). The rest of followupTriageService.CATEGORIES fold after the window: staff, vendor,
 * vendor_pitch, automated_notice, spam, unknown (personal is never shown). An item not yet triaged
 * (category NULL) is listed: nothing is folded away before it has been read.
 */
const ALWAYS_LISTED = Object.freeze(['client', 'lead', 'court_trustee', 'counsel']);
/** F3b: the digest buttons' switch — on unless '0', no seed (read beside CONFIG_KEYS, never a stop). */
const BUTTONS_KEY = 'followup_digest_buttons';
/** How long a digest button lives: Thursday's 6 PM mail is still clickable Monday evening. */
const BUTTON_LIVE_DAYS = 4;
const BUTTON_TIMEOUT = `${BUTTON_LIVE_DAYS}d`;
/** followup_digest_action refuses a digest whose office date is older than this (the links' life + a day). */
const BUTTON_DIGEST_MAX_AGE_DAYS = BUTTON_LIVE_DAYS + 1;
/** followup_digest_action acts only inside a click: a running cta_executions row younger than this. */
const BUTTON_CLICK_WINDOW_MIN = 5;
/** The one name a digest button's CTA carries — followup_digest_action finds its click by it. */
const buttonName = (itemId, digestId) => `followup ${Number(itemId)} digest ${Number(digestId)}`;
/** The three options of an item's CTA: value, label, the confirm page's question. */
const BUTTON_OPTIONS = Object.freeze([
  Object.freeze(['done', 'Done', 'Mark this follow-up done?']),
  Object.freeze(['snooze', 'Snooze 2 days', 'Snooze this follow-up for 2 days?']),
  Object.freeze(['not_needed', 'Not needed', 'Close this follow-up as not needing a reply?']),
]);
const SNOOZE_DAYS = 2;

const { firmTz } = require('../lib/firmTime');

// ── Per-person preferences (users columns; also the update-profile route's check) ──

/** Days: a list or comma string of day names → the SET value ('' = none), null → null (the firm default). */
function parseDays(v) {
  if (v === null || v === undefined) return { ok: true, value: null };
  const parts = (Array.isArray(v) ? v : String(v).split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (parts.length > 7) return { ok: false, error: 'Digest days: at most the seven days of the week' };
  const bad = parts.filter((p) => !DAYS.includes(p));
  if (bad.length) return { ok: false, error: `Digest days: unknown day ${JSON.stringify(bad[0].slice(0, 20))}` };
  return { ok: true, value: DAYS.filter((d) => parts.includes(d)).join(',') };
}

/**
 * Time: 'HH:MM' (or 'HH:MM:00') on the 5-minute grid, 00:00–23:50 → 'HH:MM:00';
 * null / '' → null (the firm default). Off the grid or later than 23:50 is
 * refused: the tick runs every 5 minutes, so 23:58 would never come round on its date.
 */
function parseTime(v) {
  if (v === null || v === undefined || v === '') return { ok: true, value: null };
  const m = TIME_RE.exec(String(v).trim());
  const mins = m ? Number(m[1]) * 60 + Number(m[2]) : -1;
  if (!m || (m[3] !== undefined && m[3] !== '00') || mins % 5 !== 0 || mins > GRID_LAST_MIN) {
    return { ok: false, error: 'Digest time must be HH:MM (24-hour) on the 5-minute grid, 00:00 to 23:50' };
  }
  return { ok: true, value: `${m[1]}:${m[2]}:00` };
}

/**
 * The digest columns an update-profile body asks to write. A key ABSENT from
 * the body is not written (an old cached client must not switch anyone off).
 * Returns { error } or { sets, vals }.
 */
function prefsFromBody(body = {}) {
  const sets = [], vals = [];
  if ('followup_digest_on' in body) {
    const v = body.followup_digest_on;
    if (![0, 1, '0', '1', true, false].includes(v)) return { error: 'Digest on/off must be 0 or 1' };
    sets.push('followup_digest_on = ?'); vals.push(v === 1 || v === '1' || v === true ? 1 : 0);
  }
  if ('followup_digest_days' in body) {
    const d = parseDays(body.followup_digest_days);
    if (!d.ok) return { error: d.error };
    sets.push('followup_digest_days = ?'); vals.push(d.value);
  }
  if ('followup_digest_time' in body) {
    const t = parseTime(body.followup_digest_time);
    if (!t.ok) return { error: t.error };
    sets.push('followup_digest_time = ?'); vals.push(t.value);
  }
  return { sets, vals };
}

// ── Settings ──

async function readConfig(db) {
  const registry = require('../lib/settingsRegistry');   // lazy require (convention)
  const firmConfig = require('../lib/firmConfig');        // lazy require (convention)
  const [rows] = await db.query('SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)', [[...CONFIG_KEYS, BUTTONS_KEY]]);
  const raw = Object.fromEntries(rows.map((r) => [String(r.key), r.value == null ? '' : String(r.value)]));
  const problems = [];
  for (const k of CONFIG_KEYS) {
    if (!(k in raw)) continue;
    const ok = registry.validate(k, raw[k]);
    if (ok !== true) problems.push(`${k}: ${ok}`);
  }
  await firmConfig.prime();
  const from = String(firmConfig.cfg('email_automations') ?? '').trim();
  if (!from) problems.push('email_automations: no sender (Config → Firm → Senders)');
  const blank = (k) => !raw[k] || !raw[k].trim();
  return {
    enabled: String(raw.followup_digest_enabled ?? '').trim() !== '0',
    buttons: String(raw[BUTTONS_KEY] ?? '').trim() !== '0',
    subject: blank('followup_digest_subject') ? 'Follow-ups' : raw.followup_digest_subject.trim(),
    defaultDays: blank('followup_digest_default_days') ? '' : parseDays(raw.followup_digest_default_days).value || '',
    defaultTime: blank('followup_digest_default_time') ? '18:00:00' : (parseTime(raw.followup_digest_default_time).value || '18:00:00'),
    openDays: blank('followup_digest_open_days') ? OPEN_DAYS_DEFAULT : Number(raw.followup_digest_open_days.trim()),
    from,
    problems,
  };
}

// ── Who is due ──

/** Is the office open at this firm-zone instant? (header: OFFICE OPEN). cache: per-tick Map by date. */
async function officeOpenAt(slot, cache = new Map()) {
  const key = slot.toISODate();
  let restricted = cache.get(key);
  if (!restricted) {
    const cal = require('./calendarService');   // lazy require (convention)
    const moment = require('moment');
    const d0 = moment(slot.toISODate());
    const d1 = moment(slot.plus({ days: 1 }).toISODate());
    restricted = await cal.daysOff(d0, d1);
    cache.set(key, restricted);
  }
  const cal = require('./calendarService');
  return !cal.isSlotRestricted(slot, restricted);
}

/** A person's slot on the office-local date of `now`, or null when today is not one of their days. */
function slotFor(user, now, cfg) {
  const today = DateTime.fromJSDate(now, { zone: firmTz() }).setLocale('en-US');
  const days = user.followup_digest_days == null ? cfg.defaultDays : String(user.followup_digest_days);
  if (!days.split(',').includes(today.toFormat('cccc'))) return null;
  const t = user.followup_digest_time == null ? cfg.defaultTime : String(user.followup_digest_time);
  const m = TIME_RE.exec(t);
  if (!m) return null;
  return DateTime.fromObject({ year: today.year, month: today.month, day: today.day, hour: Number(m[1]), minute: Number(m[2]) },
    { zone: firmTz() });
}

/** A ledger row a later tick may take again: failed before any provider call, attempts left. */
const retryable = (row) => row.state === 'failed' && Number(row.attempts) < MAX_ATTEMPTS;

/**
 * At `now` (header: WHO IS DUE): { due, done, closed }.
 *   done   — switched on, but today's ledger row is finished (never a calendar read)
 *   due    — slot come, office open at the slot and at now: claim and send
 *   closed — slot come, office closed at the slot or at now: the day is lost (recordClosed)
 * Each entry carries `row`, today's ledger row or null.
 */
async function dueAt(db, now, cfg, cache = new Map()) {
  const [users] = await db.query(
    `SELECT user, user_fname, user_lname, user_name, ${NAME_COLS}, email, roles, followup_digest_days, DATE_FORMAT(followup_digest_time, '%H:%i:%s') AS followup_digest_time
       FROM users WHERE followup_digest_on = 1 AND email IS NOT NULL AND email <> '' AND ${STAFF_WHERE}`);
  const nowDt = DateTime.fromJSDate(now, { zone: firmTz() });
  const [rows] = await db.query('SELECT id, user_id, state, attempts, error FROM followup_digests WHERE digest_date = ?', [nowDt.toISODate()]);
  const byUser = new Map(rows.map((r) => [Number(r.user_id), r]));
  const out = { due: [], done: [], closed: [] };
  for (const u of users) {
    // F3b: someone who cannot open the Follow-ups page gets no digest — never due, no ledger row (as non-staff).
    if (!rowCan(u, 'followups.view')) continue;
    const row = byUser.get(Number(u.user)) || null;
    if (row && !retryable(row)) { out.done.push(u); continue; }
    const slot = slotFor(u, now, cfg);
    if (!slot || slot.toMillis() > now.getTime()) continue;
    const e = { ...u, slot, date: slot.toISODate(), row };
    const open = (await officeOpenAt(slot, cache)) && (await officeOpenAt(nowDt, cache));
    (open ? out.due : out.closed).push(e);
  }
  return out;
}

// ── The ledger ──

/** An error → a short code safe to store (never the message). */
function errorCode(err) {
  const raw = err && (err.code ?? (err.cause && err.cause.code));
  const c = typeof raw === 'string' && /^[A-Za-z0-9_.-]{1,60}$/.test(raw) ? raw : null;
  const n = err && err.name && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : 'Error';
  return (c ? `${n}:${c}` : n).slice(0, 255);
}

/**
 * Claim (user, date). Returns { id, attempts } or null when another tick owns it or it is done.
 * A re-claim is a new episode: it clears error and alerted_at, so this attempt's
 * stuck claim or terminal failure still alerts once (an alert on an earlier
 * attempt must not silence it).
 */
async function claim(db, userId, date, now) {
  try {
    const [r] = await db.query(
      "INSERT INTO followup_digests (user_id, digest_date, state, attempts, claimed_at) VALUES (?, ?, 'claimed', 1, ?)",
      [userId, date, now]);
    return { id: r.insertId, attempts: 1, retry: false };
  } catch (err) {
    if (err.code !== 'ER_DUP_ENTRY') throw err;
  }
  const [r] = await db.query(
    `UPDATE followup_digests SET state = 'claimed', attempts = attempts + 1, claimed_at = ?, error = NULL, alerted_at = NULL, shown = NULL
      WHERE user_id = ? AND digest_date = ? AND state = 'failed' AND attempts < ?`,
    [now, userId, date, MAX_ATTEMPTS]);
  if (r.affectedRows !== 1) return null;
  const [[row]] = await db.query('SELECT id, attempts FROM followup_digests WHERE user_id = ? AND digest_date = ?', [userId, date]);
  return { id: row.id, attempts: row.attempts, retry: true };
}

/** Move OUR claim to its end state; refused (0 rows) if the claim is no longer ours. */
async function finish(db, c, fields) {
  const keys = Object.keys(fields);
  const [r] = await db.query(
    `UPDATE followup_digests SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')} WHERE id = ? AND state = 'claimed' AND attempts = ?`,
    [...keys.map((k) => fields[k]), c.id, c.attempts]);
  return r.affectedRows === 1;
}

/** When the person's last SENT digest read its list — "new since your last digest" starts there. */
async function lastSentAsOf(db, userId, date) {
  const [[r]] = await db.query(
    "SELECT MAX(as_of) AS a FROM followup_digests WHERE user_id = ? AND state = 'sent' AND digest_date < ?", [userId, date]);
  return r && r.a ? new Date(r.a) : null;
}

/**
 * Send failures known to happen BEFORE any provider call — the only ones retried
 * (header: ONCE PER PERSON PER DAY). Each entry names the file that throws it and
 * the literal text it starts with; tests/followupDigest.test.js pins every entry
 * to that source (and, in an adapter, to a line before its network call). A
 * message that drifts stops matching and the failure reads as 'unsure' — no
 * retry, the safe side. Live (2026-12-10) email_automations is a gmail row.
 * Not listed on purpose: anything the smtp adapter throws (its decrypt shares
 * one try with sendMail), a Gmail HTTP error answer, a network error, a DB error
 * in loadCredential — nothing shows the mail was not handed over.
 */
const PRE_SEND = Object.freeze([
  { file: 'services/emailService.js', prefix: 'Missing required email fields (from, to, subject)' },
  { file: 'services/emailService.js', prefix: 'Email requires at least one of: text, html' },
  { file: 'services/emailService.js', prefix: 'No credentials found for sender: ' },
  { file: 'services/emailService.js', prefix: 'sendEmailDirect requires emailRow with a provider' },
  { file: 'services/emailService.js', prefix: 'Unknown email provider ' },
  { file: 'services/emailService.js', src: ' references credential ', re: /^email_credentials \S+ references credential \S+ but it was not found$/ },
  { file: 'lib/sentBy.js', src: ': sentBy must be a users.user', re: /^emailService\.sendEmail\w{0,6}: sentBy must be a users\.user/ },
  { file: 'services/adapters/email/gmail.js', before: 'fetch(GMAIL_SEND_URL', prefix: 'Gmail adapter requires an oauth2 credential.' },
  { file: 'services/adapters/email/gmail.js', before: 'fetch(GMAIL_SEND_URL', prefix: 'Gmail adapter expected credential ' },
  { file: 'services/adapters/email/gmail.js', before: 'fetch(GMAIL_SEND_URL', prefix: 'Gmail adapter: MIME compilation failed: ' },
  { file: 'services/adapters/email/gmail.js', before: 'fetch(GMAIL_SEND_URL', prefix: 'Gmail adapter: assembled message is ' },
  { file: 'services/adapters/email/gmail.js', before: 'fetch(GMAIL_SEND_URL', prefix: 'Gmail adapter: could not obtain access token for credential ' },
  { file: 'services/adapters/email/pabbly.js', before: 'fetch(row.value', prefix: 'app_settings missing key: pabbly_internal_url' },
]);
/** emailService's fenceError codes — all thrown before the adapter is called. */
const PRE_SEND_CODES = Object.freeze(['bulk_sender_refused', 'bulk_row_requires_marketing_path', 'bulk_requires_bulk_row',
  'marketing_options_require_bulk', 'adapter_lacks_capability']);

function preSend(err) {
  if (!err) return false;
  if (typeof err.code === 'string' && PRE_SEND_CODES.includes(err.code)) return true;
  const m = String(err.message || '');
  return PRE_SEND.some((p) => (p.re ? p.re.test(m) : m.startsWith(p.prefix)));
}

/** Codes a retry or a later run would likely clear (a socket, a DNS blip, a timeout). */
const TRANSIENT_CODES = Object.freeze(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNECTION', 'ESOCKET', 'EDNS', 'EAI_AGAIN',
  'EPIPE', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_SEQUENCE_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
/** The alert convention's "transient": a coded socket/timeout error, an SMTP 4xx, an HTTP 429 / 5xx. */
function isTransient(err) {
  if (!err) return false;
  if (TRANSIENT_CODES.includes(err.code) || (err.cause && TRANSIENT_CODES.includes(err.cause.code))) return true;
  const smtp = Number(err.responseCode);
  if (smtp >= 400 && smtp < 500) return true;
  const http = Number(err.status);
  return http === 429 || (http >= 500 && http < 600);
}
/** The same judgement from a stored errorCode ('Name:CODE'). */
const transientCode = (code) => TRANSIENT_CODES.includes(String(code || '').split(':')[1]);

/** Other rows of this person alerted in the last 7 days (the convention's "repeated"). */
async function repeats(db, userId, id, now) {
  const [[prev]] = await db.query(
    'SELECT COUNT(*) AS n FROM followup_digests WHERE user_id = ? AND id <> ? AND alerted_at IS NOT NULL AND alerted_at >= ?',
    [userId, id, new Date(now.getTime() - 7 * 86_400_000)]);
  return Number(prev.n) > 0;
}

const FAIL_WHY = Object.freeze({
  attempts: (c) => `the send failed ${MAX_ATTEMPTS} times before reaching the mail provider (last error: ${c}). Nothing more is tried today`,
  unsure: (c) => `the send failed in a way that may have reached the mail provider (${c}), so it is not tried again today — the mail may have gone. Check email_log for that person`,
  closed: (c) => `the send failed (${c}) and the office closed before it could be tried again. Nothing more is sent today`,
});

/** One alert per terminal failure of a row (header). row: { id, user_id, date }. */
async function alertFailed(db, row, now, { why, code, transient }) {
  const alerting = require('../lib/alerting');   // lazy require (convention)
  const [u] = await db.query('UPDATE followup_digests SET alerted_at = ? WHERE id = ? AND alerted_at IS NULL', [now, row.id]);
  if (u.affectedRows !== 1) return false;
  const severity = !transient || (await repeats(db, row.user_id, row.id, now)) ? 'error' : 'warning';
  await alerting.alert(db, {
    source: 'followups', kind: 'followup_digest_failed', group_key: 'followup_digest_failed', severity,
    title: 'Follow-ups digest: not sent',
    message: `The follow-ups digest of user ${Number(row.user_id)} for ${row.date} was not sent: ${FAIL_WHY[why](code || 'Error')}. (followup_digests row ${Number(row.id)}.)`,
    ref_table: 'followup_digests', ref_id: row.id,
    dedup_key: `followup_digest_failed:${row.id}`,
  });
  return true;
}

/** A slot that came while the office is closed (header): the day is lost, on the record. */
async function recordClosed(db, e, now) {
  if (!e.row) {
    try {
      await db.query("INSERT INTO followup_digests (user_id, digest_date, state, attempts, claimed_at, error) VALUES (?, ?, 'closed', 0, ?, 'office_closed')",
        [e.user, e.date, now]);
      return true;
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      return false;
    }
  }
  const [r] = await db.query("UPDATE followup_digests SET state = 'closed' WHERE id = ? AND state = 'failed' AND attempts < ?", [e.row.id, MAX_ATTEMPTS]);
  if (r.affectedRows !== 1) return false;
  await alertFailed(db, { id: e.row.id, user_id: e.user, date: e.date }, now, { why: 'closed', code: e.row.error, transient: transientCode(e.row.error) });
  return true;
}

/** Stuck claims (header): one alert per row, enforced by a conditional UPDATE of alerted_at. */
async function alertStuck(db, now) {
  const alerting = require('../lib/alerting');   // lazy require (convention)
  const cutoff = new Date(now.getTime() - STUCK_MIN * 60_000);
  const [rows] = await db.query(
    "SELECT id, user_id, digest_date FROM followup_digests WHERE state = 'claimed' AND claimed_at < ? AND alerted_at IS NULL", [cutoff]);
  let raised = 0;
  for (const r of rows) {
    const [u] = await db.query("UPDATE followup_digests SET alerted_at = ?, error = 'stuck_claim' WHERE id = ? AND state = 'claimed' AND alerted_at IS NULL", [now, r.id]);
    if (u.affectedRows !== 1) continue;
    const date = r.digest_date instanceof Date ? r.digest_date.toISOString().slice(0, 10) : String(r.digest_date);
    await alerting.alert(db, {
      source: 'followups', kind: 'followup_digest_stuck', group_key: 'followup_digest_stuck',
      severity: (await repeats(db, r.user_id, r.id, now)) ? 'error' : 'warning',
      title: 'Follow-ups digest: a send never finished',
      message: `The follow-ups digest of user ${r.user_id} for ${date} was claimed more than ${STUCK_MIN} minutes ago and never finished — the process probably stopped mid-send (a deploy or a crash). It is NOT re-sent automatically, because the mail may have gone. Check email_log for that person; if nothing went, delete followup_digests row ${r.id} and the next tick sends it.`,
      ref_table: 'followup_digests', ref_id: r.id,
      dedup_key: `followup_digest_stuck:${r.id}`,
    });
    raised++;
  }
  return raised;
}

// ── Grouping and rendering (pure) ──

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/**
 * Plain text: one line, no control characters, bounded — at most `max` CHARACTERS (code points): a cut by
 * UTF-16 unit could split an emoji into a lone surrogate, which MySQL's JSON column refuses (the CTA's
 * options) — that line would lose its buttons and raise a daily alert. toWellFormed covers a lone one in the input.
 */
const flat = (s, max = 300) => Array.from(String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim())
  .slice(0, max).join('').toWellFormed();

/** Within a section: courts and trustees, counsel, clients, leads first; unknown last (manager ruling 2026-12-10). */
const CATEGORY_RANK = Object.freeze({ court_trustee: 0, counsel: 1, client: 2, lead: 3, unknown: 5 });
const PRIORITY_RANK = Object.freeze({ high: 0, normal: 1, low: 2 });
const catRank = (r) => CATEGORY_RANK[r.category] ?? 4;
const ms = (s) => (s ? new Date(s).getTime() : 0);

/**
 * rows: listFollowups rows (F4's shape; `state` is the effective state).
 * → { due_soon, new, open, folded: {count, ids}, unknown: {count, ids} } — each row in exactly one place.
 *   unknown   = the rows F4 groups 'unknown_calls' (never re-derived here)
 *   due_soon  = effective_priority 'high' — nothing else: triage's effectivePriority
 *               already raises an item whose matter has an event within 3 days
 *   new       = opened after `since` (the person's last sent digest)
 *   open      = the rest, listed in full when days_open <= openDays, its category is in
 *               ALWAYS_LISTED, or it has none yet (openDays 0: all of them)
 *   folded    = the rest of the rest (F3c): one counted line, no buttons
 * Never shown: category 'personal', a row that is not open, groups 'closed' / 'dropped'.
 */
function group(rows, { since, openDays = 0 }) {
  const g = { due_soon: [], new: [], open: [], folded: { count: 0, ids: [] }, unknown: { count: 0, ids: [] } };
  for (const r of rows) {
    if (r.category === 'personal' || r.state !== 'open') continue;
    if (r.group === 'unknown_calls') { g.unknown.count++; g.unknown.ids.push(r.id); continue; }
    if (r.group !== 'main') continue;
    if (r.effective_priority === 'high') g.due_soon.push(r);
    else if (ms(r.opened_at) > since.getTime()) g.new.push(r);
    else if (openDays > 0 && (Number(r.days_open) || 0) > openDays && r.category != null && !ALWAYS_LISTED.includes(r.category)) {
      g.folded.count++; g.folded.ids.push(r.id);
    } else g.open.push(r);
  }
  const base = (a, b) => catRank(a) - catRank(b) || (PRIORITY_RANK[a.effective_priority] ?? 3) - (PRIORITY_RANK[b.effective_priority] ?? 3);
  const evKey = (r) => (r.next_event && r.next_event.date) || '9999-12-31';
  g.due_soon.sort((a, b) => base(a, b) || (evKey(a) < evKey(b) ? -1 : evKey(a) > evKey(b) ? 1 : 0) || a.id - b.id);
  g.new.sort((a, b) => base(a, b) || ms(b.opened_at) - ms(a.opened_at) || a.id - b.id);
  g.open.sort((a, b) => base(a, b) || ms(a.opened_at) - ms(b.opened_at) || a.id - b.id);
  return g;
}

const expiredOf = (g) => (g.expired && g.expired.count ? g.expired : { count: 0, ids: [], days: [] });
const shownOf = (g) => ({ due_soon: g.due_soon.map((r) => r.id), new: g.new.map((r) => r.id), open: g.open.map((r) => r.id),
  open_folded: { count: g.folded.count, ids: g.folded.ids },
  unknown_no_message: { count: g.unknown.count, ids: g.unknown.ids },
  expired: { count: expiredOf(g).count, ids: expiredOf(g).ids } });
// The expired line counts (T5): a digest whose only line it is still goes out — the line is the notice.
const isEmpty = (g) => !g.due_soon.length && !g.new.length && !g.open.length && !g.folded.count && !g.unknown.count && !expiredOf(g).count;

const CHANNEL_LABEL = Object.freeze({ email: 'email', sms: 'text', call: 'call', voicemail: 'voicemail', web: 'website' });

/** "Mon Dec 14" for a firm-local DATE string. */
function fmtDate(d) {
  const dt = DateTime.fromISO(String(d).slice(0, 10), { zone: firmTz() }).setLocale('en-US');
  return dt.isValid ? dt.toFormat('ccc LLL d') : '';
}

/** One row's display parts, unescaped (the caller escapes for HTML or flattens for text). */
function lineParts(r) {
  const days = Number(r.days_open) || 0;
  const ev = r.next_event ? [flat(r.next_event.title, 80), r.next_event.date ? fmtDate(r.next_event.date) : ''].filter(Boolean).join(' ') : '';
  return {
    // A party with no contact shows its number or address; with a case, the case leads so the reader can place it.
    who: [r.who && r.who.kind !== 'contact' && r.case ? flat(r.case.caption || r.case.number, 80) : '',
      flat(r.who && r.who.display, 120) || 'Someone'].filter(Boolean).join(' · '),
    channels: (r.channels || []).map((c) => CHANNEL_LABEL[c] || flat(c, 20)).filter(Boolean).join(', '),
    want: flat(r.want, 255),
    matter: [r.case ? flat(r.case.number || r.case.caption, 60) : '', ev ? `next: ${ev}` : ''].filter(Boolean).join(' — '),
    matterCase: r.case ? flat(r.case.number || r.case.caption, 60) : '',
    matterNext: ev ? `next: ${ev}` : '',
    age: days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'} open`,
    urgent: r.effective_priority === 'high',
  };
}

/** The page and item links — ids only, never a name, number or address (a URL rides the Referer). */
function pageLink(base) { return `${base}${PAGE_PATH}`; }
function itemLink(base, id) { return `${base}${PAGE_PATH}${ITEM_SUFFIX}${Number(id)}`; }

/**
 * The file links of one row: { who, matter } — the contact file for a contact
 * party, the case file for its matter; null where there is none, or where the
 * id lacks the shell's shape (shellLinks falls back to the legacy search form
 * then, which can open another client's file — never used here).
 */
function fileLinks(base, r) {
  const sl = require('../lib/shellLinks');   // lazy require (convention)
  const exact = (u) => (u.includes('/?files=') ? u : null);
  return {
    who: r.who && r.who.kind === 'contact' && r.who.contact_id != null ? exact(sl.contactLink(base, r.who.contact_id)) : null,
    matter: r.case && r.case.case_id != null ? exact(sl.caseLink(base, r.case.case_id)) : null,
  };
}

/**
 * The mail: { subject, html, text }. Each item is ONE self-contained block
 * (<div data-item="id">) so per-item buttons can be added later without
 * re-laying out the mail.
 */
function render(g, { now, user, subject, baseUrl, buttons = null }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const date = DateTime.fromJSDate(now, { zone: firmTz() }).setLocale('en-US').toFormat('cccc, LLLL d');
  const subj = `${flat(subject, 120)} — ${date}`;
  const fc = g.folded ? g.folded.count : 0;
  const sections = [['Due soon', g.due_soon, 0], ['New since your last digest', g.new, 0], ['Still open', g.open, fc]].filter(([, ls, f]) => ls.length || f);
  const listed = g.due_soon.length + g.new.length + g.open.length + fc;
  const u = g.unknown.count;
  const unk = `${u} unknown caller${u === 1 ? '' : 's'} left no message`;
  const ex = expiredOf(g);
  const hello = `Hi ${flat(goesBy(user), 80) || 'there'}, ` + (listed
    ? `${listed === 1 ? 'one person is' : `${listed} people are`} waiting on the office${u ? `, and ${unk}` : ''}.`
    : u ? `${unk}.` : 'nobody is waiting on the office.');

  // F3d (Fred 2026-12-11): what this mail is and what to do with it, above the first section — counts only, no names.
  const time = DateTime.fromJSDate(now, { zone: firmTz() }).setLocale('en-US').toFormat('h:mm a');
  const hasButtons = !!(buttons && buttons.size);
  const intro = [`These are the people waiting to hear back from the firm, as of ${time}.`,
    listed && hasButtons ? 'Use the buttons under a line when it is handled, or open the full list:' : 'To see them all or mark one handled, open the full list:'];
  const foldNote = fc ? `Older follow-ups that are not from a client, a lead, the court or trustee, or counsel are counted at the end of Still open.` : '';
  const A0 = 'color:#1a5fb4';
  const h = ['<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222;max-width:680px">', `<p>${esc(hello)}</p>`];
  const t = [hello, ''];
  // The intro describes a list; a mail that carries only the expired line (T5) has none to describe.
  if (listed || u) {
    h.push(`<p data-intro style="color:#444">${esc(intro[0])} ${esc(intro[1])} <a href="${esc(pageLink(base))}" style="${A0};font-weight:bold">Open Follow-ups</a></p>`);
    t.push(`${intro[0]} ${intro[1]} ${pageLink(base)}`);
  }
  if (foldNote) h.push(`<p data-intro-folded style="color:#444">${esc(foldNote)}</p>`);
  if (foldNote) t.push(foldNote);
  t.push('');
  for (const [title, ls, folded] of sections) {
    h.push(`<h3 style="font-size:15px;margin:20px 0 8px;padding-bottom:4px;border-bottom:1px solid #ddd">${esc(title)} (${ls.length + folded})</h3>`);
    t.push(`${title.toUpperCase()} (${ls.length + folded})`);
    for (const r of ls) {
      const p = lineParts(r);
      const fl = fileLinks(base, r);
      const item = itemLink(base, r.id);
      const A = 'color:#1a5fb4;text-decoration:none';
      const matter = [p.matterCase ? (fl.matter ? `<a href="${esc(fl.matter)}" style="${A}">${esc(p.matterCase)}</a>` : esc(p.matterCase)) : '',
        p.matterNext ? esc(p.matterNext) : ''].filter(Boolean).join(' — ');
      h.push(`<div data-item="${Number(r.id)}" style="margin:0 0 12px;padding:0 0 0 10px;border-left:3px solid ${p.urgent ? '#c0392b' : '#ccc'}">` +
        `<div><a href="${esc(fl.who || item)}" style="${A};font-weight:bold">${esc(p.who)}</a>` +
        `${p.channels ? ` <span style="color:#666">(${esc(p.channels)})</span>` : ''} <span style="color:#666">· ${esc(p.age)}</span>` +
        `${p.urgent ? ' <span style="color:#c0392b;font-weight:bold">· urgent</span>' : ''}</div>` +
        `${p.want ? `<div>${esc(p.want)}</div>` : ''}` +
        `${matter ? `<div style="color:#666">${matter}</div>` : ''}` +
        `<div data-actions style="margin-top:2px;font-size:12px">${buttonsHtml(buttons && buttons.get(Number(r.id)))}<a href="${esc(item)}" style="${A}">Open in Follow-ups</a></div></div>`);
      t.push(`- ${p.who}${p.channels ? ` (${p.channels})` : ''} · ${p.age}${p.urgent ? ' · urgent' : ''}`);
      if (p.want) t.push(`  ${p.want}`);
      if (p.matter) t.push(`  ${p.matter}`);
      t.push(`  ${itemLink(base, r.id)}`);
    }
    if (folded) {   // F3c: the older Still-open items, one counted line to the page — no buttons
      const s = `${folded} older follow-up${folded === 1 ? ' is' : 's are'} still open`;
      h.push(`<p data-folded style="margin:0 0 12px">${esc(s)} — <a href="${esc(pageLink(base))}" style="color:#1a5fb4">see them on the Follow-ups page</a>.</p>`);
      t.push(`${s} — see them on the Follow-ups page: ${pageLink(base)}`);
    }
    t.push('');
  }
  if (g.unknown.count) {
    const s = unk;
    h.push(`<p style="margin-top:20px">${esc(s)} — <a href="${esc(pageLink(base))}" style="color:#1a5fb4">see them on the Follow-ups page</a>.</p>`);
    t.push(`${s} — see them on the Follow-ups page: ${pageLink(base)}`, '');
  }
  if (ex.count) {   // T5: what expiry closed since the last digest — counts only, never a number or a name
    const after = ex.days.length === 1 ? ` after ${ex.days[0]} day${ex.days[0] === 1 ? '' : 's'}` : '';
    const s = `${ex.count} unknown caller${ex.count === 1 ? ' who left no message was' : 's who left no message were'} closed${after} without calling again`;
    h.push(`<p data-expired style="margin-top:20px">${esc(s)} — <a href="${esc(pageLink(base))}" style="color:#1a5fb4">they are in the Dropped view of the Follow-ups page</a>.</p>`);
    t.push(`${s} — they are in the Dropped view of the Follow-ups page: ${pageLink(base)}`, '');
  }
  h.push(`<p style="margin-top:20px"><a href="${esc(pageLink(base))}" style="color:#1a5fb4">Open the Follow-ups page</a></p>`,
    '<p style="color:#888;font-size:12px">You get this because the follow-ups digest is on in your My Settings. This email is automated.</p></div>');
  t.push(`Open the Follow-ups page: ${pageLink(base)}`, '', 'You get this because the follow-ups digest is on in your My Settings. This email is automated.');
  return { subject: subj, html: h.join('\n'), text: t.join('\n') };
}

// ── The buttons (F3b) ──

/** The rows that get buttons: the listed items (never the collapsed unknown callers). */
const listedRows = (g) => [...g.due_soon, ...g.new, ...g.open];

/** The CTA prompt — the digest's date. It is also what a used or expired link still shows, so it names no item. */
function buttonPrompt(now) {
  return `A follow-up from a Follow-ups digest of ${DateTime.fromJSDate(now, { zone: firmTz() }).setLocale('en-US').toFormat('cccc, LLLL d')}.`;
}

/**
 * The item as the email line shows it (F3c, Fred 2026-12-11: the confirm page must say which item it closes):
 * who · channels · age (· urgent), the want line, the matter — lineParts, the mail's own parts, frozen at
 * mint. Whoever holds the link got it from the mail, which carries the same line. Nothing else: no link,
 * no other item. A personal item is never listed (group()), so never minted; it would carry nothing.
 */
function buttonItemLines(r) {
  if (!r || r.category === 'personal') return [];
  const p = lineParts(r);
  return [`${p.who}${p.channels ? ` (${p.channels})` : ''} · ${p.age}${p.urgent ? ' · urgent' : ''}`, p.want, p.matter].filter(Boolean);
}

/** The confirm (and landing) page's block: cta_links.context_html is RAW HTML on the /c/ pages, so every part is escaped here. */
function buttonContext(r) {
  const [head, ...rest] = buttonItemLines(r);
  if (!head) return null;
  return `<div style="font-weight:bold">${esc(head)}</div>` + rest.map((l) => `<div>${esc(l)}</div>`).join('');
}

/** result_template is TEXT the CTA escapes whole, but its [[…]] are tokens: an item's own "[[" must not read as one. */
const untoken = (s) => String(s).replace(/\[(?=\[)/g, '[ ');

/** One item's three CTA options, every param frozen; the result page shows the item, then the function's sentence. */
function buttonOptions(r, { digestId, userId }) {
  const item = buttonItemLines(r).map(untoken).join('\n');
  const resultTemplate = `${item ? `${item}\n\n` : ''}[[1.output.message]]`;
  return BUTTON_OPTIONS.map(([value, label, confirm]) => {
    const params = { item_id: Number(r.id), action: value, for_user: Number(userId), digest_id: Number(digestId),
      expect_last_inbound_at: String(r.last_inbound_at) };
    if (value === 'snooze') params.snooze_days = SNOOZE_DAYS;
    return { value, label, confirm_text: confirm, plan: [{ fn: 'followup_digest_action', params }], result_template: resultTemplate };
  });
}

/** One alert per person per day when buttons could not be minted; warning first, error on a repeat within 7 days. */
async function alertButtons(db, { user, now, failed, total, err }) {
  try {
    // A firm whose time zone is not known (lib/firmTime.js; never the implicit
    // tenant) is still told its buttons are missing: the day is then UTC's, and
    // the alert says so.
    let date; let zoneNote = '';
    try {
      date = DateTime.fromJSDate(now, { zone: firmTz() }).toISODate();
    } catch (z) {
      if (!(z && /^FIRM_TZ_/.test(String(z.code)))) throw z;
      date = DateTime.fromJSDate(now, { zone: 'utc' }).toISODate();
      zoneNote = ` This firm's time zone is not known (${z.code}): the date above is UTC.`;
    }
    const [[prev]] = await db.query(
      "SELECT COUNT(*) AS n FROM system_alerts WHERE kind = 'followup_digest_buttons' AND ref_table = 'users' AND ref_id = ? AND created_at > ? - INTERVAL 7 DAY",
      [Number(user.user), now]);
    const alerting = require('../lib/alerting');   // lazy require (convention)
    await alerting.alert(db, {
      source: 'followups', kind: 'followup_digest_buttons', group_key: 'followup_digest_buttons',
      severity: Number(prev && prev.n) > 0 ? 'error' : 'warning',
      title: 'Follow-ups digest: buttons could not be added',
      message: `User ${Number(user.user)}, ${date}: ${failed} of ${total} item(s) went out without Done / Snooze / Not needed (${errorCode(err)}). ` +
        'The digest itself was not held back; those lines link to the Follow-ups page only.' + zoneNote,
      ref_table: 'users', ref_id: Number(user.user),
      dedup_key: `followup_digest_buttons:${Number(user.user)}:${date}`,
    });
  } catch (e) {
    console.error('[followups digest] buttons alert failed:', e.message);
  }
}

/**
 * Mint one CTA per listed item → Map item id → { done, snooze, not_needed } URLs.
 * Never throws: a failed mint leaves that item out of the Map (no buttons on its line).
 */
async function mintButtons(db, { digestId, user, g, now }) {
  // An item with no last_inbound_at gets no buttons (the action requires the value the digest read).
  const rows = listedRows(g).filter((r) => r.last_inbound_at);
  const links = new Map();
  if (!rows.length) return links;
  let cta = null;
  let ctaLinks = null;
  let failed = 0;
  let firstErr = null;
  let su = null;
  try {
    cta = require('./ctaService');            // lazy require (convention)
    ctaLinks = require('../lib/ctaLinks');    // lazy require (convention)
    su = await require('../lib/alerting').activeSuUserId(db);   // the alert mint's own SU pick
  } catch (e) { firstErr = e; }
  if (su == null) {
    failed = rows.length;
    firstErr = firstErr || Object.assign(new Error('no active superuser to mint the buttons as'), { code: 'no_superuser' });
  } else {
    const prompt = buttonPrompt(now);
    for (const r of rows) {
      try {
        const receipt = await cta.mintCta(db, {
          name: buttonName(r.id, digestId),
          prompt,
          context_html: buttonContext(r),
          options: buttonOptions(r, { digestId, userId: user.user }),
          mode: 'once',
          timeout: BUTTON_TIMEOUT,
          protection: 'none',
          mint_source: 'su',
          minted_by: su,
          attributed_user_id: Number(user.user),
        }, { now });
        // cta_id: recorded in the ledger's shown.buttons — followup_digest_action binds to THIS link row.
        links.set(Number(r.id), { ...ctaLinks.ctaUrls(receipt.token, receipt.options).urls, cta_id: Number(receipt.id) });
      } catch (e) {
        failed++;
        if (!firstErr) firstErr = e;
      }
    }
  }
  if (failed) await alertButtons(db, { user, now, failed, total: rows.length, err: firstErr });
  return links;
}

/** The dry render's buttons: the real URL shape on the real host, with ctaLinks' placeholder token. Mints nothing. */
function placeholderButtons(g) {
  const ctaLinks = require('../lib/ctaLinks');  // lazy require (convention)
  const opts = BUTTON_OPTIONS.map(([value, label]) => ({ value, label }));
  const urls = ctaLinks.ctaUrls(ctaLinks.PLACEHOLDER_TOKEN, opts).urls;
  return new Map(listedRows(g).map((r) => [Number(r.id), urls]));
}

/** An item's three buttons (or '' when it has none) — ahead of its "Open in Follow-ups" link. */
function buttonsHtml(urls) {
  if (!urls) return '';
  const B = 'display:inline-block;padding:4px 10px;margin:0 6px 4px 0;border:1px solid #1a5fb4;border-radius:4px;color:#1a5fb4;text-decoration:none;font-weight:bold';
  return BUTTON_OPTIONS.map(([value, label]) => (urls[value] ? `<a href="${esc(urls[value])}" style="${B}">${esc(label)}</a>` : '')).join('');
}

// ── The read model seam (F4) ──

/**
 * This person's rows: their own open items plus unowned ones, from F4's shared
 * read model (never a second query over followup_items here). state 'open' =
 * stored open plus expired snoozes: a snooze still running stays out of today's mail.
 */
async function loadLines(db, user, now) {
  const list = require('./followupListService');   // lazy require (convention)
  const { rows } = await list.listFollowups(db, { owner: Number(user.user), includeUnowned: true, state: 'open', now });
  return rows;
}

// ── One person, one tick ──

/** The staff app's origin (the deepLinks / task-digest rule: app_url, never a public host). */
function appBase() {
  const { cfg } = require('../lib/firmConfig');   // lazy require (convention)
  return String(cfg('app_url') || require('../lib/tenantDefaults').implicitOrThrow('https://app.4lsg.com', 'app_url')).replace(/\/+$/, '');
}

/** Build one person's digest without sending: { group, mail, since } (the dry script and the tick share it). */
async function buildFor(db, user, now, cfg, deps = {}) {
  const load = deps.loadLines || loadLines;
  const date = DateTime.fromJSDate(now, { zone: firmTz() }).toISODate();
  const since = deps.since !== undefined ? (deps.since || new Date(now.getTime() - FIRST_DIGEST_NEW_H * 3_600_000))
    : (await lastSentAsOf(db, user.user, date)) || new Date(now.getTime() - FIRST_DIGEST_NEW_H * 3_600_000);
  const lines = await load(db, user, now);
  const g = group(lines, { since, openDays: cfg.openDays });
  // T5: what expiry closed since the last digest, in the same owner scope (theirs plus unowned).
  // until = now, the as_of this digest stores: each close is counted in exactly one digest (review L2).
  g.expired = await require('./followupListService').expiredSince(db, { owner: Number(user.user), includeUnowned: true, since, until: now }); // lazy require (convention)
  // F3b: the buttons — minted by the tick (after its claim), placeholders in the dry render, none when off.
  const buttons = !isEmpty(g) && typeof deps.buttons === 'function' ? await deps.buttons(g) : null;
  const mail = isEmpty(g) ? null : render(g, { now, user, subject: cfg.subject, baseUrl: deps.baseUrl || appBase(), buttons });
  // The minted links' ids per item ({ "<item id>": <cta_links.id> }) — the dry render's placeholders carry none.
  const buttonIds = {};
  if (buttons) for (const [id, b] of buttons) if (b && Number.isInteger(b.cta_id)) buttonIds[String(id)] = b.cta_id;
  return { group: g, mail, since, buttons: buttons ? buttons.size : 0, buttonIds };
}

/**
 * One tick. deps: { now: Date, loadLines } — tests inject them; production
 * uses the real clock and the read model. The send is always
 * emailService.sendEmail with sent_by 0 (tests/followupsF1bSentByCallers).
 */
async function runTick(db, deps = {}) {
  const now = deps.now || new Date();
  const out = { enabled: null, stop: null, due: 0, sent: 0, empty: 0, failed: 0, unsure: 0, closed: 0, skipped: 0, stuck_alerts: 0 };
  const cfg = await readConfig(db);
  out.enabled = cfg.enabled;
  if (!cfg.enabled) return out;
  if (cfg.problems.length) {
    out.stop = 'config';
    out.problems = cfg.problems;
    const alerting = require('../lib/alerting');   // lazy require (convention)
    await alerting.alert(db, {
      source: 'followups', kind: 'followup_digest_config', group_key: 'followup_digest_config', severity: 'error',
      title: 'Follow-ups digest: a setting is wrong',
      message: `${cfg.problems.join('\n')}\n\nNo follow-ups digest is sent until it is fixed.`,
      dedup_key: `followup_digest_config:${DateTime.fromJSDate(now, { zone: firmTz() }).toISODate()}`,
    });
    return out;
  }
  out.stuck_alerts = await alertStuck(db, now);
  const emailService = require('./emailService');   // lazy require (convention); tests stub its sendEmail
  const { due, done, closed } = await dueAt(db, now, cfg, deps.workdayCache || new Map());
  out.due = due.length;
  out.skipped += done.length;
  for (const e of closed) if (await recordClosed(db, e, now)) out.closed++;
  // A failure before any provider call: retryable; the last attempt alerts.
  const failRetryable = async (u, c, err, fields = {}) => {
    const code = errorCode(err);
    if (!(await finish(db, c, { ...fields, state: 'failed', error: code }))) return;
    out.failed++;
    if (c.attempts >= MAX_ATTEMPTS) await alertFailed(db, { id: c.id, user_id: u.user, date: u.date }, now, { why: 'attempts', code, transient: isTransient(err) });
  };
  for (const u of due) {
    const c = await claim(db, u.user, u.date, now);
    if (!c) { out.skipped++; continue; }
    let built;
    const mint = deps.buttons !== undefined ? deps.buttons
      : cfg.buttons ? (g) => mintButtons(db, { digestId: c.id, user: u, g, now }) : null;
    try {
      built = await buildFor(db, u, now, cfg, { ...deps, buttons: mint });
    } catch (err) {
      await failRetryable(u, c, err);
      continue;
    }
    const shownObj = shownOf(built.group);
    if (built.mail && built.buttonIds && Object.keys(built.buttonIds).length) shownObj.buttons = built.buttonIds;
    const shown = JSON.stringify(shownObj);
    if (!built.mail) {
      if (await finish(db, c, { state: 'empty', as_of: now, shown })) out.empty++;
      else out.skipped++;
      continue;
    }
    // F3b: `shown` is on the claimed row BEFORE the send — a digest button acts only on an item its row
    // lists, so a row stuck 'claimed' after a send keeps working buttons, and one that died before its
    // send (shown NULL) accepts none. Not ours any more → no send.
    // A DB error here is provably pre-send: the row goes 'failed' (retryable), the tick goes on to the next person.
    try {
      if (!(await finish(db, c, { shown }))) { out.skipped++; continue; }
    } catch (err) {
      await failRetryable(u, c, err);
      continue;
    }
    try {
      await emailService.sendEmail(db, { from: cfg.from, to: u.email, subject: built.mail.subject, html: built.mail.html, text: built.mail.text, sent_by: 0 });
    } catch (err) {
      if (preSend(err)) { await failRetryable(u, c, err, { as_of: now, shown }); continue; }
      const code = errorCode(err);
      if (await finish(db, c, { state: 'unsure', as_of: now, shown, error: code })) {
        out.unsure++;
        await alertFailed(db, { id: c.id, user_id: u.user, date: u.date }, now, { why: 'unsure', code, transient: isTransient(err) });
      }
      continue;
    }
    // A false finish means another tick finished this row: not ours to report.
    if (await finish(db, c, { state: 'sent', sent_at: new Date(), as_of: now, shown, error: null })) out.sent++;
    else out.skipped++;
  }
  return out;
}

module.exports = {
  runTick, buildFor, mintButtons, placeholderButtons, buttonOptions, dueAt, slotFor, officeOpenAt, readConfig, claim, finish, alertStuck, alertFailed, recordClosed, lastSentAsOf,
  group, render, lineParts, fileLinks, shownOf, isEmpty, errorCode, preSend, isTransient, loadLines,
  parseDays, parseTime, prefsFromBody,
  DAYS, PAGE_PATH, ITEM_SUFFIX, CATEGORY_RANK, MAX_ATTEMPTS, STUCK_MIN, STATES, CONFIG_KEYS, STAFF_WHERE, PRE_SEND, PRE_SEND_CODES,
  TRANSIENT_CODES, GRID_LAST_MIN, BUTTONS_KEY, BUTTON_TIMEOUT, BUTTON_OPTIONS, SNOOZE_DAYS,
  BUTTON_LIVE_DAYS, BUTTON_DIGEST_MAX_AGE_DAYS, BUTTON_CLICK_WINDOW_MIN, buttonName, rowCan, buttonContext, buttonItemLines,
};
