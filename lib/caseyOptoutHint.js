// lib/caseyOptoutHint.js — Casey v2 S6d-5: a send card SAYS the recipient has
// opted out BEFORE Approve (ruling 17's other half — ref/archive/
// ASK_CASEY_ACTIONS_PLAN.md item 17: "the send card shows the opt-out up front
// and sends acknowledge_optout only on the user's explicit confirm"; S6d-4
// built the confirm, this builds the showing).
//
// A hint is computed ON READ, never stored: the owner's card reads
// (services/casey/cards.js presentFor — the turn's `card` line and
// GET /api/casey/cards/:id) ask the SAME gate the send route will ask at
// Approve (services/optoutService.js optoutGate, acknowledged = whatever the
// stored body says, i.e. false for every send body api_write accepts), for the
// destination the route would read from the stored body. The hint's text IS the
// route's refusal message, so the card, the confirm and a declined step read the
// same words. A step that is not pending carries no hint: its outcome says what
// happened. Any failure here (an unparseable body, a `$N.field` reference not
// yet filled in, a number the route would refuse, the gate throwing) yields NO
// hint — the route still decides at Approve; the hint is a courtesy, never the
// gate. Routes covered: the SMS send (`/api/phone-lines/:id/sms`), the mail
// hub's send and schedule (`/api/mail/send[/schedule]` — today operational
// email never refuses, so no hint shows; the lookup is still the route's) and
// the CTA send (`/api/cta/:id/send`, body.channel decides — its `dry_run:true`
// sends nothing and is not gated, so no hint; its number parser is the route's
// own `phone10`, digits only, not the SMS route's `normalizeTo`). The
// `/internal/*/send` routes never reach a card (lib/caseySensitivity
// NEVER_PROPOSABLE), the esign / campaign test sends take no consent gate.
// "As the route reads it" holds for SMS and CTA; the mail branch reads more
// shapes than `validateSendBody` accepts (a bare-string Cc, comma lists,
// `{address}` objects) — harmless while operational email never refuses, and a
// shape the route would 400 on earns at most a hint, never a missing one.
// `path_sent` / `body_sent` are read first for the S3c shape, but a PENDING step
// has not been claimed, so today they are always null there.
'use strict';

const SMS_RE = /^\/api\/phone-lines\/[^/]+\/sms$/;
const MAIL_RE = /^\/api\/mail\/send(\/schedule)?$/;
const CTA_RE = /^\/api\/cta\/[^/]+\/send$/;
const REF_RE = /^\$\d+\./;   // S3c: a value filled from an earlier step's answer — not known until the claim
const OPEN_CARD = Object.freeze(['proposed', 'approved']);   // = services/casey/cards.js OPEN (pinned by its test): a step of a closed card never runs

/** The path the way the router matched it (lib/routeCatalog: case-insensitive, trailing slash optional). */
function routePath(step) {
  return String(step.path_sent || step.path || '').split('?')[0].toLowerCase().replace(/\/+$/, '');
}

function parseBody(body) {
  if (body == null) return null;
  if (typeof body === 'object') return body;
  try { const v = JSON.parse(body); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch (_) { return null; }
}

/**
 * One SMS destination as the SMS route reads it (`phoneCommsService.normalizeTo`, which takes any value through
 * String()): ten digits, or null when the route would refuse the value (its 400) or cannot know it yet (a `$N` ref).
 * The require sits OUTSIDE the try: a load failure must surface through optoutHint's warn, never read as "no hint".
 */
function smsDest(raw) {
  if (raw == null || (typeof raw === 'string' && REF_RE.test(raw))) return null;
  const { normalizeTo } = require('../services/phoneCommsService'); // lazy require (convention)
  try { return normalizeTo(raw).ten; } catch (err) { if (err && err.status === 400) return null; throw err; }
}

/** The CTA send route's own number parser (routes/api.cta.js phone10): digits only, 10 or a leading-1 eleven — on a STRING only (the route answers 400 for anything else before its gate). */
function ctaPhone10(raw) {
  if (typeof raw !== 'string' || REF_RE.test(raw)) return null;
  const d = String(raw).replace(/\D/g, '');
  if (d.length === 10) return d;
  if (d.length === 11 && d[0] === '1') return d.slice(1);
  return null;
}

/** The mail hub's recipients (To, Cc, Bcc — strings, comma lists, {email}/{address} objects), lower-cased; references skipped. */
function emailDests(body) {
  const out = [];
  for (const k of ['to', 'cc', 'bcc']) {
    const v = body[k];
    const list = Array.isArray(v) ? v : v == null ? [] : [v];
    for (const r of list) {
      const s = typeof r === 'string' ? r : r && typeof r === 'object' ? (r.email || r.address || '') : '';
      for (const part of String(s).split(',')) {
        const a = part.trim().toLowerCase();
        if (a && !REF_RE.test(a)) out.push(a);
      }
    }
  }
  return out;
}

/**
 * What the send route will ask the gate for this step: { channel:'sms'|'email', dest, acknowledged } — or
 * null when the step is not a gated send, or the destination cannot be known from the stored body.
 */
function gateArgsOf(step) {
  const path = routePath(step);
  const body = parseBody(step.body_sent != null ? step.body_sent : step.body);
  if (!body) return null;
  const acknowledged = body.acknowledge_optout === true;
  if (SMS_RE.test(path)) { const ten = smsDest(body.to); return ten ? { channel: 'sms', dest: ten, acknowledged } : null; }
  if (MAIL_RE.test(path)) { const dests = emailDests(body); return dests.length ? { channel: 'email', dest: dests, acknowledged } : null; }
  if (CTA_RE.test(path)) {
    if (body.dry_run === true) return null;   // the route answers a dry run before its gate: nothing is sent, nothing asked
    if (body.channel === 'sms') { const ten = ctaPhone10(body.to); return ten ? { channel: 'sms', dest: ten, acknowledged } : null; }
    if (body.channel === 'email') { const dests = emailDests({ to: body.to }); return dests.length ? { channel: 'email', dest: dests, acknowledged } : null; }
  }
  return null;
}

/** The route's refusal, as the gate would answer at Approve → { message } | null. Never throws. */
async function optoutHint(db, step) {
  try {
    const args = gateArgsOf(step);
    if (!args) return null;
    const gate = await require('../services/optoutService').optoutGate(db, args);   // lazy require (convention)
    const msg = gate && gate.refusal && gate.refusal.body && gate.refusal.body.message;
    return msg ? { message: String(msg) } : null;
  } catch (err) {
    console.warn(`[casey] opt-out hint skipped for step ${step.step_no}: ${err && err.message}`);
    return null;
  }
}

/**
 * The presented card with `optout: { message }` on each PENDING send step of an OPEN card whose recipient has
 * opted out (a closed card's pending steps never run — nothing to warn about). Never throws.
 */
async function withOptoutHints(db, card) {
  if (!card || !Array.isArray(card.steps) || !OPEN_CARD.includes(card.status)) return card;
  const steps = [];
  for (const s of card.steps) {
    const hint = s.status === 'pending' ? await optoutHint(db, s) : null;
    steps.push(hint ? { ...s, optout: hint } : s);
  }
  return { ...card, steps };
}

module.exports = { gateArgsOf, optoutHint, withOptoutHints, routePath, OPEN_CARD, SMS_RE, MAIL_RE, CTA_RE };
