// services/sendGate.js
//
/**
 * The block at sending. Nothing automated leaves while the firm is closed, on
 * a quiet day only what that day allows, and in the night nothing automated to
 * a client (lib/closedDays.js says which days; services/calendarService.js
 * openStates and nightHours say when). Scheduling already keeps
 * off those days; this is for everything that fires on its own clock.
 *
 * WHO ASKS
 *   phoneService.sendSms / sendMms and emailService.sendEmail ask on every
 *   call, so a sender nobody thought about is held, not let through. A held
 *   message is stored (holdMessage) and goes out when the stretch ends.
 *   The workflow and sequence engines ask first (beforeStep) and put off the
 *   STEP: its conditions are then judged when it really runs, and what follows
 *   keeps its spacing. Campaigns ask before each recipient (campaignService).
 *   emailService.sendEmailDirect does not ask: its callers are the comms hub (a
 *   person) and campaigns; tests/sendGate.test.js pins that list. Mail a person
 *   set to go LATER is asked about when they set it, and again by the job
 *   ('later', services/mailbox/mailboxScheduledSendService.js).
 *
 * PURPOSE        closed   quiet    night
 *   automated    waits    waits    waits    the default
 *   staff        waits    goes     goes     a notice to the firm's own people
 *   reminder     waits    goes     goes     about an appointment that is coming;
 *                                           waits at night unless its hour is
 *                                           counted from the appointment's
 *   later        waits    goes     goes     set by a person, or gathered for
 *                                           one; goes when the days are unknown
 *   alert        goes     goes     goes     something is broken now (critical)
 *   reply        goes     goes     goes     answers what someone did just now (a
 *                                           login code, a booking confirmation)
 *   person       goes     goes     goes     a signed-in person sent it (sentBy
 *                                           > 0); the routes ask them first
 *                                           (confirmClosed)
 *
 * WHEN IT GOES
 *   'reopen'    as soon as the stretch ends; in the night (app_settings
 *               `firm_night`), when the firm opens the next morning
 *               (`firm_hours`). Not all in one minute: each recipient has a
 *               place of their own in the first SPREAD_S seconds, the same for
 *               every message, so two to one person keep their order.
 *   'next_day'  the next allowed day at the same hour
 * If the days cannot be known, or the question itself fails, everything but
 * later, alert, reply and person waits, and is tried again every few minutes.
 * If the firm's TIME ZONE is not known (a tenant other than the implicit one
 * with no valid firm_timezone), later waits too: only alert, reply and person
 * go — they never ask.
 */
'use strict';

const { DateTime } = require('luxon');
const calendar = require('./calendarService');

const { firmTz } = require('../lib/firmTime');
const UNKNOWN_RETRY_MS = 10 * 60 * 1000;
const MORNING = '09:00';
const SPREAD_S = 600;
const DAYS = 45;
const PURPOSES = Object.freeze(['automated', 'staff', 'reminder', 'later', 'alert', 'reply', 'person']);
const WHEN_CLOSED = Object.freeze(['', 'reopen', 'next_day', 'quiet', 'skip', 'send']);
/**
 * The functions whose step the engines put off. The rest are caught by the two
 * senders. The esign ones are here because their email is the provider's own;
 * request_decision because its time to answer runs from the step.
 */
const STEP_SENDS = Object.freeze(['send_sms', 'send_mms', 'send_email', 'esign_remind', 'esign_send_from_template', 'esign_recall', 'request_decision']);

const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-10);

/** Is every recipient one of the firm's own: a user's address or phone, or a mailbox it sends from? */
async function isStaff(db, to) {
  const list = (Array.isArray(to) ? to : String(to == null ? '' : to).split(',')).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length) return false;
  const mails = list.filter((x) => x.includes('@')).map((x) => (/<([^>]+)>/.exec(x) || [null, x])[1].toLowerCase());
  const phones = list.filter((x) => !x.includes('@')).map(digits);
  if (phones.some((p) => p.length !== 10)) return false;
  // A person's or the automations user's: an AI user's row is never a staff address (lib/userKind.js).
  const [users] = await db.query(`SELECT email, phone FROM users WHERE ${require('../lib/userKind').notAiSql()}`);   // lazy require (convention)
  const [boxes] = mails.length ? await db.query('SELECT email FROM email_credentials') : [[]];
  const known = new Set([...users, ...boxes].map((r) => String(r.email || '').toLowerCase()).filter(Boolean));
  const lines = new Set(users.map((u) => digits(u.phone)).filter((p) => p.length === 10));
  return mails.every((m) => known.has(m)) && phones.every((p) => lines.has(p));
}

const hhmm = (t) => t.toFormat('HH:mm');
/** Is this wall-clock time in the night? `night` = calendar.nightHours(); it crosses midnight. */
const inNight = (time, night) => !!night && (time >= night[0] || time < night[1]);

/** A recipient's place in the first minutes, 1..SPREAD_S seconds; 1 with nobody named. Never 0: a job due in the very second a stretch ends could find it not over yet. */
function placeOf(to) {
  if (to == null || to === '') return 1;
  const s = String(to);
  const key = s.includes('@') ? s.toLowerCase().trim() : digits(s) || s;
  return 1 + parseInt(require('crypto').createHash('sha256').update(key).digest('hex').slice(0, 8), 16) % SPREAD_S;
}

/** The first moment after `now` that `blocked` lets through, and not in the night. */
function releaseAt(at, now, blocked, how, { night = null, to = null } = {}) {
  let t = DateTime.fromJSDate(now, { zone: firmTz() });
  const last = t.plus({ days: DAYS - 1 });
  // Opening time, or MORNING where the firm has none that day or opens in the
  // night, or the night's own end where that is later.
  const morning = (d) => {
    const opens = calendar.opensAt(d);
    const time = [opens, MORNING].find((x) => x && !inNight(x, night)) || night[1];
    const [hour, minute] = time.split(':').map(Number);
    return d.set({ hour, minute, second: 0, millisecond: 0 });
  };
  // Their place after `d`, unless it falls into the next stretch or the night.
  const placed = (d) => {
    const mine = d.plus({ seconds: placeOf(to) });
    return blocked(at(mine.toJSDate())) || inNight(hhmm(mine), night) ? d.plus({ seconds: 1 }) : mine;
  };
  if (how === 'next_day') {
    const dark = inNight(hhmm(t), night);
    for (let d = t.plus({ days: 1 }); d < last; d = d.plus({ days: 1 })) {
      const slot = dark ? morning(d) : d;
      if (blocked(at(slot.toJSDate()))) continue;
      return (dark ? placed(slot) : slot).toJSDate();
    }
    return last.toJSDate();   // asked again then
  }
  while (t < last) {
    const s = at(t.toJSDate());
    if (blocked(s)) { t = DateTime.fromJSDate(s.until, { zone: firmTz() }); continue; }
    if (inNight(hhmm(t), night)) { t = morning(hhmm(t) >= night[0] ? t.plus({ days: 1 }) : t); continue; }
    return placed(t).toJSDate();
  }
  return last.toJSDate();
}

/**
 * May this go now? null = yes; else { until, state, name }.
 * A purpose of 'automated' to the firm's own people counts as 'staff'.
 *   nightToo  a reminder whose hour is not counted from the appointment's: to a
 *             client it waits for the morning like anything else
 */
async function check(db, { purpose = 'automated', to = null, how = 'reopen', nightToo = false, now = new Date() } = {}) {
  if (!PURPOSES.includes(purpose)) throw new Error(`sendGate: unknown purpose "${purpose}"`);
  if (purpose === 'reply' || purpose === 'person' || purpose === 'alert') return null;
  let at;
  try {
    at = await calendar.openStates(now, DAYS);
  } catch (err) {
    // A firm whose time zone is not known (lib/firmTime.js — never the implicit
    // tenant), or no tenant at all: nothing can be said about its hours, so
    // EVERY purpose that asks waits, 'later' too — "go when the days are
    // unknown" is for a calendar that could not be read, not for a firm whose
    // clock is unknown. Tried again every few minutes; the firm's own alert
    // list is told once a day (noZone).
    const zone = err && /^(FIRM_TZ_|NO_TENANT$)/.test(String(err.code)) ? String(err.code) : null;
    if (zone) {
      await noZone(db, zone, now);
      return { state: 'unknown', zone, name: null, until: new Date(now.getTime() + UNKNOWN_RETRY_MS) };
    }
    if (err.code !== calendar.UNKNOWN) console.error('[sendGate] the closed-day check failed:', err);
    if (purpose === 'later') return null;
    return { state: 'unknown', name: null, until: new Date(now.getTime() + UNKNOWN_RETRY_MS) };
  }
  const s = at(now), night = calendar.nightHours();
  const dark = inNight(hhmm(DateTime.fromJSDate(now, { zone: firmTz() })), night);
  if (s.state === 'open' && !dark) return null;
  const staff = (purpose === 'automated' || nightToo) && await isStaff(db, to).catch((err) => { console.error('[sendGate] staff check failed (waiting):', err.message); return false; });
  const quietWaits = purpose === 'automated' && !staff;
  const blocked = (x) => x.state === 'closed' || (x.state === 'quiet' && quietWaits);
  if (blocked(s)) return { state: s.state, name: s.name, until: releaseAt(at, now, blocked, how, { night, to }) };
  if (dark && (quietWaits || (nightToo && !staff))) return { state: 'night', name: null, until: releaseAt(at, now, blocked, 'reopen', { night, to }) };
  return null;
}

/**
 * A send held because the firm's time zone is not known: one log line by code,
 * and — when it is the firm's setting that is missing — one row a day in that
 * firm's own alert list (the handle is its own; alert() never throws). With no
 * tenant at all there is no list to write to.
 */
async function noZone(db, code, now) {
  console.error(`[sendGate] held: the firm's time zone is not known (${code})`);
  if (code === 'NO_TENANT') return;
  await require('../lib/alerting').alert(db, {   // lazy require (convention)
    source: 'send_gate', kind: 'send_held_no_time_zone', group_key: 'send_held_no_time_zone',
    severity: code === 'FIRM_TZ_NOT_LOADED' ? 'warning' : 'error',
    title: 'Messages are being held: this firm\'s time zone is not set',
    message: `A message or a scheduled send asked whether the firm is open and could not be answered (${code}): the firm's time zone is not known, so neither are its hours. ` +
      'It is held and asked again every few minutes, and so is everything else that waits for open hours. Set the firm\'s time zone (firm_timezone); nothing is lost meanwhile.',
    context: { code },
    dedup_key: `send_held_no_time_zone:${code}:${now.toISOString().slice(0, 10)}`,
  });
}

/** The words for a log line or a stored result. */
const why = (held) => (held.state === 'unknown'
  ? (held.zone ? 'the firm\'s time zone is not set' : 'the firm\'s closed days could not be read')
  : held.state === 'night' ? 'it is night'
  : `the firm ${held.state === 'closed' ? 'is closed' : 'keeps a quiet day'} (${held.name})`);

/**
 * What an engine does with a step about to run. null = run it; { skip } = pass
 * over it; else { until } = put it off.
 *   step      { fn, params } — resolved
 *   reminder  it belongs to an appointment that is coming
 *   nightToo  such a reminder, at an hour not counted from the appointment's
 *   before    that appointment: putting the step off past it means skipping it
 *   how       the engine's own choice when the step names none
 */
async function beforeStep(db, { fn, params, reminder = false, nightToo = false, before = null, how = 'reopen', now = new Date() }) {
  if (!STEP_SENDS.includes(fn)) return null;
  const choice = String((params && params.when_closed) || '');
  if (choice === 'send') return null;
  const asks = fn === 'request_decision' && params ? params : null;
  const staff = !!asks && asks.recipient_kind === 'user';
  const to = asks ? [asks.recipient_email, asks.recipient_phone].filter(Boolean).join(',') : params && params.to;
  const held = await check(db, {
    purpose: reminder || choice === 'quiet' ? 'reminder' : staff ? 'staff' : 'automated', to,
    nightToo: !staff && (nightToo || (choice === 'quiet' && !reminder)),
    how: choice === 'next_day' || choice === 'reopen' ? choice : how, now,
  });
  if (!held) return null;
  if (held.state !== 'unknown' && ((choice === 'skip' && held.state !== 'night') || (before && held.until >= new Date(before)))) return { ...held, skip: true, until: null };
  return held;
}

/** Store work for `until`. Returns the job's id. */
async function storeJob(db, name, data, until, attempts = 3) {
  const [r] = await db.query(
    `INSERT INTO scheduled_jobs (type, scheduled_time, status, name, data, max_attempts) VALUES ('one_time', ?, 'pending', ?, ?, ?)`,
    [until, name.slice(0, 200), JSON.stringify(data), attempts]);
  return r.insertId;
}

const heldName = (held, what) => `Held until ${held.state === 'night' ? 'morning' : 'the firm reopens'}: ${what}`;
const heldResult = (held, jobId) => ({ held: true, reason: why(held), until: held.until.toISOString(), job_id: jobId });

/**
 * For a send function run outside an engine (a trigger action, a hook target, a
 * scheduled job): store the CALL, so its own checks (opt-out, the design) run
 * again when it goes. null = go ahead. Its own job type, not internal_function:
 * the params are resolved already, and that type would fill {{setting.…}} a
 * second time, in words an outsider typed (lib/settingRefs.js).
 */
const isSend = (fn) => fn.startsWith('send_');
async function holdCall(db, fn, params) {
  const held = await beforeStep(db, { fn, params, reminder: params._send_purpose === 'reminder' });   // the engine's mark
  if (!held) return null;
  if (held.skip) return { skipped: true, reason: why(held) };
  const clean = Object.fromEntries(Object.entries(params).filter(([k]) => k === '_send_purpose' || k === '_execution_id' || !k.startsWith('_')));
  const id = await storeJob(db, heldName(held, fn), { type: 'held_call', function_name: fn, params: clean }, held.until, isSend(fn) ? 3 : 1);
  console.log(`[sendGate] ${fn} held until ${held.until.toISOString()} — ${why(held)} (job ${id})`);
  return heldResult(held, id);
}

/** nodemailer attachments with bytes in them → a shape JSON keeps. */
const packed = (args) => args.map((a) => (a && Array.isArray(a.attachments)
  ? { ...a, attachments: a.attachments.map((x) => (Buffer.isBuffer(x.content) ? { ...x, content: x.content.toString('base64'), encoding: 'base64' } : x)) } : a));

/**
 * The two senders' question. channel 'sms' | 'mms' | 'email', args = the
 * sender's own arguments after db. null = send it now.
 */
async function holdMessage(db, { channel, to, args, purpose, sentBy }) {
  const p = purpose || (Number(sentBy) > 0 ? 'person' : 'automated');
  const held = await check(db, { purpose: p, to });
  if (!held) return null;
  const id = await storeJob(db, heldName(held, channel), { type: 'held_message', channel, purpose: p, args: packed(args) }, held.until);
  console.log(`[sendGate] ${channel} held until ${held.until.toISOString()} — ${why(held)} (job ${id})`);
  return heldResult(held, id);
}

/**
 * May the provider have taken it? Then the message is never tried again. The
 * campaigns' rule, and stricter: a 5xx or a fetch that died without a reason
 * counts as "may have".
 */
function mayHaveGone(err) {
  const msg = String((err && err.message) || '');
  if (/\b(?:API|SMS|MMS) 5\d\d:/.test(msg)) return true;
  if (msg === 'fetch failed' && !(err.cause && err.cause.code)) return true;
  return require('./campaignService').isAmbiguousSendError(err);   // lazy: campaignService asks this module
}

/**
 * lib/job_executor's held_message: send a stored message once. Closed again
 * (the list changed) → { deferred }. An opt-out that arrived meanwhile stands.
 */
async function release(db, job) {
  const { channel, purpose, args } = typeof job.data === 'string' ? JSON.parse(job.data) : job.data;
  const email = channel === 'email';
  const to = email ? args[0].to : args[1];
  const held = await check(db, { purpose, to });
  if (held) return { deferred: true, retryAtMs: held.until.getTime(), reason: why(held) };
  if (!await isStaff(db, to) && (await require('./optoutService').findOptedOut(db, email ? 'email' : 'sms', to)).length) {
    return { skipped: true, reason: 'recipient opted out' };
  }
  const { withIdempotency } = require('../lib/requestIdempotency');
  const { value } = await withIdempotency(db, { userId: 0, scope: 'held_message.send', key: `held-job-${job.id}` }, async () => {
    // 'reply' = already asked, a moment ago
    if (email) return require('./emailService').sendEmail(db, { ...args[0], purpose: 'reply', sent_by: args[0].sent_by });
    const phone = require('./phoneService');
    const { sentBy } = args[args.length - 1];
    if (channel === 'mms') return phone.sendMms(db, args[0], args[1], args[2], args[3], { purpose: 'reply', sentBy });
    return phone.sendSms(db, args[0], args[1], args[2], { purpose: 'reply', sentBy });
  }, { releaseOnError: (err) => !mayHaveGone(err) });
  return { sent: true, channel, result: value };
}

/**
 * lib/job_executor's held_call: run a stored call once. A text or email that
 * certainly did not go is tried again; an e-sign call never is, since a second
 * try could make a second envelope.
 */
async function releaseCall(db, job, run) {
  const { function_name: fn, params } = typeof job.data === 'string' ? JSON.parse(job.data) : job.data;
  const held = await beforeStep(db, { fn, params, reminder: params._send_purpose === 'reminder' });
  if (held && held.skip) return { skipped: true, reason: why(held) };
  if (held) return { deferred: true, retryAtMs: held.until.getTime(), reason: why(held) };
  const { withIdempotency } = require('../lib/requestIdempotency');
  const { value } = await withIdempotency(db, { userId: 0, scope: 'held_call.run', key: `held-job-${job.id}` },
    () => run(fn, params), { releaseOnError: (err) => isSend(fn) && !mayHaveGone(err) });
  return value;
}

/** The 409 body for a person sending at `when`, or null. `scheduled`: it is set to go then, not now. */
async function closedRefusal(when, { scheduled = false } = {}) {
  let s;
  try { s = (await calendar.openStates(when, 5))(when); }
  catch (err) { if (err.code === calendar.UNKNOWN) return null; throw err; }
  if (s.state !== 'closed') return null;
  const until = DateTime.fromJSDate(s.until, { zone: firmTz() }).setLocale('en-US').toFormat("cccc 'at' h:mm a");
  return {
    status: 'error', code: 'FIRM_CLOSED', closed_name: s.name, until: s.until.toISOString(), ...(scheduled ? { scheduled: true } : {}),
    message: scheduled ? `The firm is closed at that time (${s.name}), until ${until}. Nothing was scheduled.`
      : `The firm is closed now (${s.name}) until ${until}. Nothing was sent.`,
  };
}

/**
 * A person is about to send while the firm is closed: refuse once, with a 409
 * the shell turns into a question (public/index.html apiSend). Quiet days ask
 * nothing. When the days cannot be known a person is not stopped.
 */
async function confirmClosed(req, res, next) {
  try {
    const user = req.auth && req.auth.type === 'jwt' ? Number(req.auth.userId) : 0;
    // A preview sends nothing.
    if (!(user > 0) || String(req.get('X-Send-While-Closed') || '') === '1' || (req.body && req.body.dry_run === true)) return next();
    const refusal = await closedRefusal(new Date());
    return refusal ? res.status(409).json(refusal) : next();
  } catch (err) { return next(err); }
}

// Not an access rule (lib/routeCatalog.js): the routes stay a staff member's, and a Casey card may propose them;
// its steps run through the shell, which asks.
confirmClosed.authMeta = Object.freeze({ kind: 'flag', flag: 'asksWhenClosed' });

module.exports = { check, beforeStep, holdCall, holdMessage, release, releaseCall, confirmClosed, closedRefusal, mayHaveGone, isStaff, releaseAt, why, PURPOSES, WHEN_CLOSED, STEP_SENDS };
