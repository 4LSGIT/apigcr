/**
 * Internal Email Test Route — diagnostic only.
 *
 *   GET  /internal/email-test/credentials
 *        List email_credentials rows (smtp_pass omitted).
 *
 *   GET  /internal/email-test/credentials/oauth                  [Slice 2]
 *        List credentials rows where type='oauth2'. Tokens are NOT decrypted
 *        or returned — only presence flags + expiry metadata. client_secret
 *        is stripped from the returned config blob.
 *
 *   POST /internal/email-test/send
 *        Body: {
 *          from_id,                  // email_credentials.id — optional iff
 *                                    //   from_email_override is provided
 *          to,                       // string or string[]
 *          subject,
 *          text?,
 *          html?,
 *          attachments?,             // smtp-style inline (nodemailer format)
 *          attachmentUrls?,          // string | object | array — passed as attachment_urls
 *
 *          // Slice 2 overrides — when ANY is set, the route bypasses the
 *          // public emailService.sendEmail and calls sendEmailDirect with
 *          // a cloned-or-synthesized emailRow. Lets Fred test Gmail through
 *          // any verified Send-as alias without modifying any production
 *          // email_credentials row.
 *          provider_override?,       // 'gmail' | 'smtp' | 'pabbly'
 *          credential_id_override?,  // number | null
 *          from_email_override?,     // string (verified alias address)
 *          from_name_override?,      // string
 *        }
 *        Returns { ok, result } / { ok: false, error }.
 *
 * A bulk_ok row (a marketing transport, YisraMail T1 §5.2) is neither listed
 * nor sendable here, with or without overrides: the SES row is exercised by
 * scripts/yisramailT1Acceptance.js, never by this diagnostic route.
 *
 * SEND GRANT (E1b): a staff login needs Send on the mailbox behind from_id
 * (mailboxService.staffEmailSenderIdGate). from_email_override, provider_override
 * and credential_id_override build a sender no grant speaks for, so a staff
 * login may send any of them, null included, only as a superuser; an API key is
 * not asked. For every caller from_email_override is one plain ASCII address,
 * and from_name_override (open to all who reach this route) cannot carry an
 * address: no quotes, backslashes, angle brackets, control characters or
 * encoded words.
 *
 * Guarded by the automations.manage capability (automation credential
 * security S4, 2026-12-25): the OAuth list names stored credentials, and
 * credential_id_override names one to send with — both are what
 * lib/credentialUseGate.js keeps to holders of that capability. A system-only
 * credential is not listed here. Routes auto-mount via the routes/internal/ scan.
 */

const express      = require('express');
const router       = express.Router();
const requireAuth  = require('../../lib/auth.requireAuth');
const emailService = require('../../services/emailService');
const { sentByOf } = require('../../lib/sentBy');   // F1b: who sent it (rc_messages_log / email_log.sent_by)

const { isSuperuser, staffEmailSenderIdGate } = require('../../services/mailboxService');
const { isOneAddress } = require('../../lib/resetAddress');

// The stamped capability gate, so the route catalog reads it (a 403 without it).
const manage = requireAuth({ audience: 'staff', can: 'automations.manage', allowApiKey: true });

// isOneAddress judges the lower-cased value, and some letters outside ASCII
// lower-case into it (U+212A, the Kelvin sign, becomes "k"): MySQL calls that
// another address, the mailer sends as the "k" one. So the raw value is ASCII.
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;
// The adapters write the name inside quotes before the address: a name that
// ends the quotes would put another address in the From.
// eslint-disable-next-line no-control-regex
const NAME_BREAKS_HEADER = /["\\<>\x00-\x1f\x7f-\x9f\u2028\u2029]/;
// =?charset?B?…?= is shown decoded, so it could spell any of the above.
const ENCODED_WORD = /=\?.*\?=/;
const FROM_NAME_MAX = 64;   // email_credentials.from_name

const OVERRIDE_REFUSED = 'Only a superuser can override the sender address, provider or login on a test send. Pick a configured sender instead.';
const BULK_REFUSED = 'bulk_sender_refused: that row is a marketing (bulk) transport — the diagnostic sender never sends from it';

// ─────────────────────────────────────────────────────────────
// GET /internal/email-test/credentials
//   List email_credentials rows. smtp_pass intentionally omitted.
// ─────────────────────────────────────────────────────────────

router.get('/internal/email-test/credentials', manage, async (req, res) => {
  try {
    const [rows] = await req.db.query(
      `SELECT id, email, provider, from_name, credential_id
         FROM email_credentials
        WHERE bulk_ok = 0
         ORDER BY id`
    );
    res.json({ ok: true, credentials: rows });
  } catch (err) {
    console.error('[email-test] GET credentials failed:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /internal/email-test/credentials/oauth
//
//   List credentials rows where type='oauth2'. NO secrets are decrypted
//   or returned. The credentials.config blob is parsed and client_secret
//   is stripped. Other config fields (auth_url, token_url, scopes,
//   client_id, etc.) are returned so Fred can identify which connector
//   each credential targets — the schema has no explicit provider
//   distinguisher column, so the auth_url + scopes are the only "which
//   provider is this?" tells.
// ─────────────────────────────────────────────────────────────

router.get('/internal/email-test/credentials/oauth', manage, async (req, res) => {
  try {
    const [rows] = await req.db.query(
      `SELECT id, name, oauth_status,
              access_token_expires_at, last_refreshed_at,
              CASE WHEN access_token  IS NULL THEN 0 ELSE 1 END AS has_access_token,
              CASE WHEN refresh_token IS NULL THEN 0 ELSE 1 END AS has_refresh_token,
              config, allowed_urls
         FROM credentials
        WHERE type = 'oauth2' AND system_only = 0
        ORDER BY id`
    );

    const sanitized = rows.map(r => {
      let cfg = null;
      try {
        cfg = r.config
          ? (typeof r.config === 'string' ? JSON.parse(r.config) : r.config)
          : null;
        if (cfg && typeof cfg === 'object' && 'client_secret' in cfg) {
          delete cfg.client_secret;
        }
      } catch {
        cfg = null;
      }
      let allowed = null;
      try {
        allowed = r.allowed_urls
          ? (typeof r.allowed_urls === 'string' ? JSON.parse(r.allowed_urls) : r.allowed_urls)
          : null;
      } catch {
        allowed = null;
      }
      return {
        id: r.id,
        name: r.name,
        oauth_status: r.oauth_status,
        has_access_token:  !!r.has_access_token,
        has_refresh_token: !!r.has_refresh_token,
        access_token_expires_at: r.access_token_expires_at,
        last_refreshed_at:       r.last_refreshed_at,
        config: cfg,                 // client_secret stripped
        allowed_urls: allowed,
      };
    });

    res.json({ ok: true, credentials: sanitized });
  } catch (err) {
    console.error('[email-test] GET credentials/oauth failed:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /internal/email-test/send
//
//   No overrides → look up emailRow by from_id, call public sendEmail.
//   Any override given → load baseRow if from_id, apply overrides,
//                        call sendEmailDirect.
//
//   Override semantics: a missing override field falls back to the
//   loaded baseRow's value. To use an override path without a base row,
//   from_email_override must be provided (since the resolved emailRow
//   needs an `email` value).
// ─────────────────────────────────────────────────────────────

router.post('/internal/email-test/send', manage, async (req, res) => {
  const {
    from_id, to, subject, text, html,
    attachments, attachmentUrls,
    provider_override,
    credential_id_override,
    from_email_override,
    from_name_override,
  } = req.body || {};

  if (!to || !subject) {
    return res.status(400).json({
      ok: false,
      error: 'Missing required fields: to, subject',
    });
  }

  const usingOverrides = (
    provider_override     !== undefined ||
    credential_id_override !== undefined ||
    from_email_override   !== undefined ||
    from_name_override    !== undefined
  );

  if (!from_id && !usingOverrides) {
    return res.status(400).json({
      ok: false,
      error: 'Missing required field: from_id (or provide overrides)',
    });
  }
  if (!from_id && !from_email_override) {
    return res.status(400).json({
      ok: false,
      error: 'When from_id is omitted, from_email_override is required',
    });
  }
  // TEXT before SQL (CLAUDE.md), and one address (header).
  if (from_id && (!['number', 'string'].includes(typeof from_id) || !/^[1-9]\d{0,9}$/.test(String(from_id)))) {
    return res.status(400).json({ ok: false, error: 'from_id must be an email_credentials id' });
  }
  if (from_email_override != null && (typeof from_email_override !== 'string' || !PRINTABLE_ASCII.test(from_email_override) || !isOneAddress(from_email_override))) {
    return res.status(400).json({ ok: false, error: 'from_email_override must be one plain email address' });
  }
  if (from_name_override != null && (typeof from_name_override !== 'string' || from_name_override.length > FROM_NAME_MAX || NAME_BREAKS_HEADER.test(from_name_override) || ENCODED_WORD.test(from_name_override))) {
    return res.status(400).json({ ok: false, error: `from_name_override must be plain text of at most ${FROM_NAME_MAX} characters, without quotes ("), backslashes, < or >, line breaks or encoded words (=?…?=)` });
  }

  try {
    if (req.auth.type === 'jwt') {
      const picksOwnSender = [from_email_override, provider_override, credential_id_override].some((v) => v !== undefined);
      if (picksOwnSender && !(await isSuperuser(req.db, req.auth.userId))) return res.status(403).json({ ok: false, error: OVERRIDE_REFUSED });
      const gate = from_id ? await staffEmailSenderIdGate(req.db, req.auth.userId, from_id) : null;
      if (gate && !gate.ok && !gate.unknown) return res.status(gate.status).json({ ok: false, error: gate.message });   // unknown: a 404 below
    }
    // ─── No overrides → original public path ───
    if (!usingOverrides) {
      const [[row]] = await req.db.query(
        'SELECT email, bulk_ok FROM email_credentials WHERE id = ? LIMIT 1',
        [from_id]
      );
      if (!row) {
        return res.status(404).json({
          ok: false,
          error: `No email_credentials row with id=${from_id}`,
        });
      }
      if (emailService.isBulkRow(row)) {
        return res.status(400).json({ ok: false, error: BULK_REFUSED });
      }

      const result = await emailService.sendEmail(req.db, {
        from:            row.email,
        to,
        subject,
        text,
        html,
        attachments,
        attachment_urls: attachmentUrls,
        sent_by:         sentByOf(req),
      });

      return res.json({ ok: true, result });
    }

    // ─── Overrides path → load baseRow if from_id, then clone+mutate ───
    let baseRow = null;
    if (from_id) {
      const [[row]] = await req.db.query(
        'SELECT * FROM email_credentials WHERE id = ? LIMIT 1',
        [from_id]
      );
      if (!row) {
        return res.status(404).json({
          ok: false,
          error: `No email_credentials row with id=${from_id}`,
        });
      }
      if (emailService.isBulkRow(row)) {
        return res.status(400).json({ ok: false, error: BULK_REFUSED });
      }
      baseRow = row;
    }

    const emailRow = {
      id:            baseRow?.id ?? null,
      email:         from_email_override ?? baseRow?.email,
      from_name:     from_name_override  ?? baseRow?.from_name ?? '',
      provider:      provider_override   ?? baseRow?.provider,
      // credential_id_override may legitimately be null (to clear linkage);
      // distinguish "not set" from "set to null" by checking undefined.
      credential_id: (credential_id_override !== undefined)
                       ? credential_id_override
                       : (baseRow?.credential_id ?? null),
      // SMTP-only columns — passed through verbatim if a base row exists,
      // unused for gmail/pabbly providers. The smtp adapter reads these.
      smtp_host:   baseRow?.smtp_host,
      smtp_port:   baseRow?.smtp_port,
      smtp_user:   baseRow?.smtp_user,
      smtp_pass:   baseRow?.smtp_pass,
      smtp_secure: baseRow?.smtp_secure,
      // Carried so sendEmailDirect's own fence refuses too (T1), should the
      // check above ever be lost: a clone keeps the base row's SMTP login.
      bulk_ok:     baseRow?.bulk_ok ?? 0,
    };

    if (!emailRow.email) {
      return res.status(400).json({
        ok: false,
        error: 'Resolved emailRow has no email — provide from_email_override or a from_id whose row has an email',
      });
    }
    if (!emailRow.provider) {
      return res.status(400).json({
        ok: false,
        error: 'Resolved emailRow has no provider — provide provider_override or a from_id whose row has a provider',
      });
    }

    const result = await emailService.sendEmailDirect(req.db, emailRow, {
      from:            emailRow.email,
      to,
      subject,
      text,
      html,
      attachments,
      attachment_urls: attachmentUrls,
      sent_by:         sentByOf(req),
    });

    return res.json({
      ok: true,
      result,
      // Echo the resolved emailRow (sans smtp_pass) so the operator can
      // confirm what was actually used.
      resolved_email_row: {
        id:            emailRow.id,
        email:         emailRow.email,
        from_name:     emailRow.from_name,
        provider:      emailRow.provider,
        credential_id: emailRow.credential_id,
      },
    });
  } catch (err) {
    console.error('[email-test] POST send failed:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;