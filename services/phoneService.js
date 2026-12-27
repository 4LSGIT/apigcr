// services/phoneService.js
//
// Telecom router — single chokepoint for all SMS/MMS sends.
// Public API:
//   sendSms(db, from, to, message, { sentBy } = {})
//   sendMms(db, from, to, text, attachmentUrl, { sentBy } = {})
//     sentBy → rc_messages_log.sent_by: a users.user when a signed-in person
//     typed it, 0 for an automation or an API-key caller; omitted → NULL (no
//     default here). lib/sentBy.js; every caller's value is pinned in
//     tests/followupsF1bSentByCallers.test.js.
//   getProviderMetadata() → public-facing per-provider metadata map
//   credentialMatchesRequirements(cred, requirements) → bool
//   normalizeE164(num) → '+1XXXXXXXXXX' | the '+…' input as-is | null
//
// Dispatch:
//   1. resolveLine: phone_lines lookup by 10-digit `from`. Reject if
//      missing/inactive/uncredentialed.
//   2. Capability check: adapter.capabilities[channel] AND, for MMS,
//      phone_lines.mms_capable.
//   3. Load the credential row (used for adapter authentication).
//   4. Adapter call. Adapter is responsible for HTTP/auth/provider-shape.
//   5. Log result to rc_messages_log (success or error).
//
// Adapter contract — services/adapters/phone/<provider>.js:
//   {
//     displayName: string,                     // UI label
//     capabilities: { sms: bool, mms: bool, ... },
//     credentialRequirements: { ...columnSpec },  // credentials-row matcher
//     formHints: { <field>: { help?, label?, placeholder? } },  // optional
//     async sendSms(db, { from, to, message,           line, credential }) → providerResult,
//     async sendMms(db, { from, to, text, attachmentUrl, line, credential }) → providerResult,
//   }
//   from is 10 digits (strip-only). to is +E.164. line + credential are
//   pre-loaded rows. Adapter returns whatever the provider returned;
//   shape is opaque to phoneService and to callers.
//
// Future cloud-tasks queue: insert at the adapter call line. Resolver,
// capability checks, credential load, and logging are all queue-agnostic.

const { loadCredential } = require('../lib/credentialInjection');
const { checkSentBy } = require('../lib/sentBy');
const sendGate = require('./sendGate');
const { reportLogWriteFailure } = require('../lib/logWriteAlert');

// Whitelist of provider → adapter. Avoids dynamic require() based on a
// DB-controlled string. Add a new entry to onboard a new provider.
const ADAPTERS = {
  ringcentral: require('./adapters/phone/ringcentral'),
  quo:         require('./adapters/phone/quo'),
};

// Frozen list of provider keys. Exported for admin route validation
// (Admin → Channels → Phone lines). Single source of truth for what
// counts as a valid provider in the system.
const VALID_PROVIDERS = Object.freeze(Object.keys(ADAPTERS));

// ─── Number helpers ──────────────────────────────────────────────────

function tenDigit(num) {
  return num?.toString().replace(/\D/g, '').slice(-10) || '';
}

function normalizeE164(num) {
  if (!num) return null;
  const c = num.toString().replace(/\D/g, '');
  if (c.length === 11 && c.startsWith('1')) return `+${c}`;
  if (c.length === 10) return `+1${c}`;
  if (num.toString().startsWith('+')) return num.toString();
  return null;
}

// ─── Resolve ──────────────────────────────────────────────────────────

async function resolveLine(db, from) {
  const fromClean = tenDigit(from);
  if (!fromClean) throw new Error(`Invalid from number: ${from}`);

  const [[line]] = await db.query(
    `SELECT id, phone_number, display_name, provider, provider_id,
            credential_id, active, mms_capable
       FROM phone_lines
      WHERE phone_number = ? LIMIT 1`,
    [fromClean]
  );
  if (!line)               throw new Error(`No phone line found for number: ${from}`);
  if (!line.active)        throw new Error(`Phone line ${from} is inactive`);
  if (!line.credential_id) throw new Error(`Phone line ${from} has no credential_id assigned`);

  const adapter = ADAPTERS[line.provider];
  if (!adapter) {
    throw new Error(`No adapter registered for provider '${line.provider}' (line ${from})`);
  }

  const credential = await loadCredential(db, line.credential_id);
  if (!credential) {
    throw new Error(`Credential ${line.credential_id} not found for line ${from}`);
  }

  return { line, adapter, credential, fromClean };
}

// ─── Logging (rc_messages_log — temp table, real logs are auto-written
//     elsewhere; this stays for now per memory). Always log the 10-digit
//     `from`, never the provider_id (PN-id for Quo).
//     Provider-specific identifiers go inside rc_response. ────────────

function logToTable(db, kind, status, fields) {
  const cols = ['type', 'from_number', 'to_number', 'message', 'sent_by'];
  const vals = [kind, fields.from, fields.to, fields.message ?? null, fields.sentBy ?? null];

  if (kind === 'mms') {
    cols.push('attachment_filename', 'attachment_url');
    vals.push(fields.attachmentFilename ?? null, fields.attachmentUrl ?? null);
  }

  cols.push('status');
  vals.push(status);

  if (status === 'success') {
    cols.push('rc_response');
    vals.push(JSON.stringify(fields.providerResult ?? {}));
  } else {
    cols.push('error_message');
    vals.push(fields.errorMessage ?? '');
  }

  db.query(
    `INSERT INTO rc_messages_log (${cols.join(',')})
     VALUES (${cols.map(() => '?').join(',')})`,
    vals
  ).catch(e => {
    console.error('[phoneService] log write failed:', e.message);
    reportLogWriteFailure(db, 'rc_messages_log', e, 'phoneService logToTable');   // F1b review: a missing column alerts once a day
  });
}

// ─── Filename parsing for MMS log (best-effort metadata) ──────────────

function filenameFromUrl(url) {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return last || 'attachment';
  } catch {
    return 'attachment';
  }
}

// ─── Public: sendSms ──────────────────────────────────────────────────

async function sendSms(db, from, to, message, opts) {
  if (!from)    throw new Error('phoneService.sendSms requires from');
  if (!to)      throw new Error('phoneService.sendSms requires to');
  if (!message) throw new Error('phoneService.sendSms requires message');
  const sentBy = checkSentBy(opts == null ? undefined : opts.sentBy, 'phoneService.sendSms');

  const toE164 = normalizeE164(to);
  if (!toE164) throw new Error(`Invalid to number: ${to}`);

  const ctx = await resolveLine(db, from);

  if (!ctx.adapter.capabilities?.sms) {
    throw new Error(`Provider '${ctx.line.provider}' does not support SMS`);
  }

  // The firm is closed, or keeps a quiet day: stored, and sent when it reopens.
  // opts.purpose says what this message is (services/sendGate.js); unsaid =
  // automated, unless a person sent it.
  const held = await sendGate.holdMessage(db, { channel: 'sms', to: toE164, purpose: opts?.purpose, sentBy, args: [from, to, message, opts || {}] });
  if (held) return held;

  try {
    const result = await ctx.adapter.sendSms(db, {
      from: ctx.fromClean,
      to:   toE164,
      message,
      line: ctx.line,
      credential: ctx.credential,
    });
    logToTable(db, 'sms', 'success', {
      from: ctx.fromClean, to: toE164, message, providerResult: result, sentBy,
    });
    return result;
  } catch (err) {
    logToTable(db, 'sms', 'error', {
      from: ctx.fromClean, to: toE164, message, errorMessage: err.message, sentBy,
    });
    throw err;
  }
}

// ─── Public: sendMms ──────────────────────────────────────────────────

async function sendMms(db, from, to, text, attachmentUrl, opts) {
  if (!from)          throw new Error('phoneService.sendMms requires from');
  if (!to)            throw new Error('phoneService.sendMms requires to');
  if (!attachmentUrl) throw new Error('phoneService.sendMms requires attachmentUrl');
  const sentBy = checkSentBy(opts == null ? undefined : opts.sentBy, 'phoneService.sendMms');

  const toE164 = normalizeE164(to);
  if (!toE164) throw new Error(`Invalid to number: ${to}`);

  const ctx = await resolveLine(db, from);

  if (!ctx.adapter.capabilities?.mms) {
    throw new Error(`Provider '${ctx.line.provider}' does not support MMS`);
  }
  if (!ctx.line.mms_capable) {
    throw new Error(`Phone line ${from} is not MMS-capable (provider=${ctx.line.provider})`);
  }

  const held = await sendGate.holdMessage(db, { channel: 'mms', to: toE164, purpose: opts?.purpose, sentBy, args: [from, to, text, attachmentUrl, opts || {}] });
  if (held) return held;

  const attachmentFilename = filenameFromUrl(attachmentUrl);

  try {
    const result = await ctx.adapter.sendMms(db, {
      from: ctx.fromClean,
      to:   toE164,
      text: text || '',
      attachmentUrl,
      line: ctx.line,
      credential: ctx.credential,
    });
    logToTable(db, 'mms', 'success', {
      from: ctx.fromClean, to: toE164, message: text || null,
      attachmentFilename, attachmentUrl, providerResult: result, sentBy,
    });
    return result;
  } catch (err) {
    logToTable(db, 'mms', 'error', {
      from: ctx.fromClean, to: toE164, message: text || null,
      attachmentFilename, attachmentUrl, errorMessage: err.message, sentBy,
    });
    throw err;
  }
}

// ─── Public: getProviderMetadata ─────────────────────────────────────

/**
 * Returns a public-facing per-provider metadata map. Consumed by
 * routes/api.phoneLines.js (GET /admin response and POST/PUT validation)
 * so the frontend can render the provider dropdown, hints, credential
 * filter, and capability-driven UI without hardcoding provider names.
 *
 * Returned shape:
 *   {
 *     <provider_key>: {
 *       displayName: string,
 *       capabilities: { ...adapter-declared booleans },
 *       credentialRequirements: { ...adapter-declared key/value spec },
 *       formHints: { ...adapter-declared per-field hint map (may be empty) },
 *     },
 *     ...
 *   }
 *
 * Adapter `send` functions are NOT included; this is read-only metadata.
 */
function getProviderMetadata() {
  const result = {};
  for (const [key, adapter] of Object.entries(ADAPTERS)) {
    result[key] = {
      displayName: adapter.displayName,
      capabilities: adapter.capabilities,
      credentialRequirements: adapter.credentialRequirements,
      formHints: adapter.formHints || {},
    };
  }
  return result;
}

// ─── Public: credentialMatchesRequirements ───────────────────────────

/**
 * Generic credentials-row matcher. Walks the requirements spec and
 * checks each key/value pair against the credentials row. Used by:
 *   - routes/api.phoneLines.js  (server-side enforcement on POST and PUT)
 *   - public/connections.html   (mirrored client-side for dropdown filter)
 *
 * The frontend has its own copy of this function — 4 lines isn't worth
 * crossing the wire for. Keep the two copies in sync.
 *
 * Returns true if every key in requirements exists on cred with strict
 * equality; false otherwise. Empty requirements object matches all
 * credentials (no adapter declares empty today). null/undefined
 * requirements fails closed.
 */
function credentialMatchesRequirements(cred, requirements) {
  if (!cred || !requirements) return false;
  for (const [key, expectedValue] of Object.entries(requirements)) {
    if (cred[key] !== expectedValue) return false;
  }
  return true;
}

/**
 * Registry accessor — service-side dispatch to a provider adapter goes through
 * HERE, never via require('./adapters/phone/<p>') from another service: one
 * whitelist, one place capability flags mean anything (phone-delivery S1:
 * outboundSync; the comms archive sweeps: archiveFetch, via
 * commsArchiveCommon.archiveAdapter). Returns null for an unknown provider.
 */
function getAdapter(provider) {
  return ADAPTERS[provider] || null;
}

module.exports = {
  sendSms,
  sendMms,
  getProviderMetadata,
  credentialMatchesRequirements,
  getAdapter,

  // Exposed for the admin Phone lines tab: VALID_PROVIDERS for route
  // validation. Read-only — do not mutate.
  VALID_PROVIDERS,

  // Exposed for the temp test route + future channel additions.
  _resolveLine: resolveLine,

  // The canonical E.164 normalizer — exported for CTA phone inputs
  // (services/ctaService.js, ref/CTA_DESIGN.md §12). Note: a '+…' input is
  // passed through UNCHANGED; callers that need a strict shape check it.
  normalizeE164,
};