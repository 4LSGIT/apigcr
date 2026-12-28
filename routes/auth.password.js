// routes/auth.password.js
//
/**
 * Password Routes
 * ----------------------------------------
 * POST /auth/forgot-password    (public)  — send reset email, to the recovery
 *                                           address when one is set, else the
 *                                           staff address (lib/resetAddress.js)
 * POST /auth/reset-password     (public)  — consume token, set new password
 * POST /api/auth/change-password (JWT)    — logged-in password change
 *
 * A password is stored only as its bcrypt hash; the hash and the reset link
 * are read and written through lib/userSecrets.js.
 *
 * RATE LIMITING NOTE:
 *   The public endpoints (/auth/forgot-password, /auth/reset-password) should
 *   be protected by express-rate-limit in production. Example:
 *     const rateLimit = require('express-rate-limit');
 *     const resetLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5 });
 *     router.post('/auth/forgot-password', resetLimiter, async (req, res) => { ... });
 */

const express = require("express");
const { generateToken } = require("../lib/token");
const bcrypt = require("bcrypt");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const jwtOrApiKey = require("../lib/auth.jwtOrApiKey");
const emailService = require("../services/emailService");
const { cfg } = require("../lib/firmConfig");
const { resetAddressOf } = require("../lib/resetAddress");
const { verifyOwnPassword, auditOwn } = require("../lib/ownPassword");
const { setPassword } = require("../lib/mcpOauthUserRevoke");
const { personWithHash, personByResetToken, setResetLink } = require("../lib/userSecrets");
const { withTransaction } = require("../lib/withTransaction");
const { implicitOnly, implicitOrThrow, ownAppUrl } = require("../lib/tenantDefaults");

const BCRYPT_ROUNDS = 12;
// Every value below comes from a public JSON body and must be TEXT before it
// reaches SQL. mysql2 writes an array parameter as a bare list — `[0]` becomes
// the number 0 — and MySQL then compares the string column as a number, where
// every token that does not start with a digit 1–9 equals 0. A reset token is
// also held to its two real shapes (lib/token: 22 base62; legacy 64 hex).
const isText = (v) => typeof v === "string" && v.length > 0;
const RESET_TOKEN_RE = /^(?:[A-Za-z0-9]{22}|[0-9a-f]{64})$/;
const RESET_EXPIRY_MINUTES = 60;
// Read per call (not module-load consts) so live edits of the
// email_automations / email_it / app_url settings apply without a redeploy.
// The literals are 4LSG's and answer the implicit tenant only
// (lib/tenantDefaults.js). Another tenant with no sender or no app_url gets a
// throw — resetRoute() below turns it into "no reset" — and with no IT
// address, no "reset requested" notice: never the first firm's mailbox.
const FROM_EMAIL = () => cfg("email_automations") || implicitOrThrow("automations@4lsg.com", "email_automations");
const IT_EMAIL = () => cfg("email_it") || implicitOnly("IT@4lsg.com", "email_it");
// ownAppUrl: the implicit tenant's app_url exactly as set; another tenant's
// must be a plain https address and is used as its ORIGIN, else it throws
// TENANT_SETTING_INVALID — a link carrying a live token is never built on
// text that is not one.
const BASE_URL = () => ownAppUrl(cfg("app_url")) || implicitOrThrow("https://app.4lsg.com", "app_url");

/**
 * Where a reset mail comes from, where its link opens and who is told —
 * decided BEFORE a token exists, so a tenant that cannot be mailed correctly
 * has no live token stored. The link's host is the tenant's own app_url
 * setting (for a tenant other than the implicit one: its https origin, see
 * ownAppUrl), never the request's Host header. Throws TENANT_SETTING_MISSING
 * for such a tenant with no sender or no app_url, TENANT_SETTING_INVALID for
 * an app_url that is not a plain https address; the implicit tenant's answer
 * is what it always was.
 */
function resetRoute() {
  return { from: FROM_EMAIL(), base: BASE_URL(), it: IT_EMAIL() };
}

// 5 requests per IP per 15 minutes — prevent reset-email spam and token brute-forcing
const resetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: "Too many requests. Please try again in 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─────────────────────────────────────────
// POST /auth/forgot-password  (public)
// Body: { identifier }  — username or email
// ─────────────────────────────────────────
router.post("/auth/forgot-password", resetLimiter, async (req, res) => {
  const { identifier } = req.body;

  if (!isText(identifier) || identifier.length > 255) {
    return res.status(400).json({ error: "Please provide a username or email" });
  }

  // Always return the same response regardless of whether the user exists
  const genericOk = {
    status: "success",
    message: "If an account matches, a reset link has been sent."
  };

  // Sender, link base and IT address first (resetRoute): a tenant whose reset
  // mail cannot be built gets no token, no mail and the same generic answer.
  // Its own alert list is told once a day (code and setting name only).
  let route;
  try {
    route = resetRoute();
  } catch (err) {
    const known = err && (err.code === "TENANT_SETTING_MISSING" || err.code === "TENANT_SETTING_INVALID");
    console.error(`forgot-password refused: ${(err && err.code) || "error"}${known ? ` (${err.setting}, tenant ${err.tenantId})` : ""}`);
    if (known) {
      require("../lib/alerting").alert(req.db, {   // lazy; never throws
        source: "auth",
        kind: "password_reset_unavailable",
        severity: "error",
        group_key: "password_reset_unavailable",
        dedup_key: `password_reset_unavailable:${err.setting}:${new Date().toISOString().slice(0, 10)}`,
        title: "Password reset emails cannot be sent: a setting is missing or not usable",
        message: `A password reset was asked for and refused (${err.code}): the setting "${err.setting}" is ${err.code === "TENANT_SETTING_INVALID" ? "not a plain https address (https://host, no username or password)" : "not set"}. No reset link was created. Set it, then ask for the reset again.`,
        context: { code: err.code, setting: err.setting },
      });
    }
    return res.json(genericOk);
  }

  try {
    // Look up by username OR email
    const [rows] = await req.db.query(
      "SELECT user, username, email, recovery_email FROM users WHERE username = ? OR email = ? LIMIT 1",
      [identifier, identifier]
    );

    // Where the link goes: the recovery address when set, else the staff one.
    // (An AI user, lib/userKind.js, has neither address, so no link is made or
    // sent for one; a link is no use to it either: reset-password below finds
    // nobody for an AI user and lib/userSecrets.js stores no password for one.)
    const sendTo = rows.length ? resetAddressOf(rows[0]) : "";
    if (!sendTo) {
      // No user or no address on file — still return generic response
      return res.json(genericOk);
    }

    const user = rows[0];

    // Generate token and expiry
    const token = generateToken(); // 22-char base62 (lib/token); legacy rows 64-hex
    const expires = new Date(Date.now() + RESET_EXPIRY_MINUTES * 60 * 1000);

    // Stored only if the reset's home is still the one just read: a recovery
    // address or staff address changed in between would leave a live link
    // at the old home. Nothing stored → nothing sent, same generic answer.
    // The mail goes only after this has committed.
    const stored = await withTransaction(req.db, async (conn) => {
      const [same] = await conn.query(
        "SELECT user FROM users WHERE user = ? AND recovery_email <=> ? AND email <=> ? FOR UPDATE",
        [user.user, user.recovery_email, user.email]
      );
      return same.length === 1 && await setResetLink(conn, user.user, token, expires);
    });
    if (!stored) {
      return res.json(genericOk);
    }

    const resetLink = `${route.base}/reset-password?token=${token}`;

    // Send reset email to user (fire-and-forget after response)
    res.json(genericOk);

    // ── Post-response emails ──
    emailService.sendEmail(req.db, {
      from: route.from,
      to: sendTo,
      subject: "Password Reset Request",
      sent_by: 0,
      purpose: "reply",
      html: `
        <p>Hello,</p>
        <p>A password reset was requested for the account <strong>${user.username}</strong>.</p>
        <p>Click the link below to reset your password. This link expires in ${RESET_EXPIRY_MINUTES} minutes.</p>
        <p><a href="${resetLink}">${resetLink}</a></p>
        <p>If you did not request this, you can safely ignore this email.</p>
      `
    }).catch(err => console.error("Failed to send reset email:", err.message));

    // Notify IT — the tenant's own (route.it is null for a tenant that named none)
    if (route.it) emailService.sendEmail(req.db, {
      from: route.from,
      to: route.it,
      subject: `Password Reset Requested: ${user.username}`,
      sent_by: 0,
      text: `User "${user.username}" (email: ${user.email || "none"}) requested a password reset at ${new Date().toISOString()}. The link was sent to their ${user.recovery_email ? "recovery address" : "staff address"}.`
    }).catch(err => console.error("Failed to send IT notification:", err.message));

  } catch (err) {
    console.error("forgot-password error:", err);
    // Still return generic response — don't leak internal errors
    res.json(genericOk);
  }
});


// ─────────────────────────────────────────
// POST /auth/reset-password  (public)
// Body: { token, new_password }
// ─────────────────────────────────────────
router.post("/auth/reset-password", resetLimiter, async (req, res) => {
  const { token, new_password } = req.body;

  if (!isText(token) || !isText(new_password)) {
    return res.status(400).json({ error: "Token and new password are required" });
  }

  if (new_password.length < 4) {
    return res.status(400).json({ error: "Password must be at least 4 characters" });
  }

  // Not a token's shape: the same answer as an unknown one, and no query.
  if (!RESET_TOKEN_RE.test(token)) {
    return res.status(400).json({ error: "Invalid or expired reset link. Please request a new one." });
  }

  try {
    // Find user with valid, non-expired token
    const user = await personByResetToken(req.db, token);

    if (!user) {
      return res.status(400).json({ error: "Invalid or expired reset link. Please request a new one." });
    }

    const hash = await bcrypt.hash(new_password, BCRYPT_ROUNDS);

    // One transaction (lib/mcpOauthUserRevoke.js setPassword): the new hash,
    // the link spent, password_version + 1, and the AI-app connections made
    // under the old password ended. A failure leaves the old password.
    // The link is tested again IN the write: used, replaced or cleared while
    // the hash above was computed, it sets nothing.
    const set = await setPassword(req, user.user, hash, { resetToken: token });
    if (!set.found) {
      return res.status(400).json({ error: "Invalid or expired reset link. Please request a new one." });
    }

    res.json({ status: "success", message: "Password updated successfully." });

  } catch (err) {
    console.error("reset-password error:", err);
    res.status(500).json({ error: "Failed to reset password" });
  }
});


// ─────────────────────────────────────────
// POST /api/auth/change-password  (protected)
// Body: { current_password, new_password }
// ─────────────────────────────────────────
router.post("/api/auth/change-password", jwtOrApiKey, async (req, res) => {
  const { current_password, new_password } = req.body;

  if (!isText(current_password) || !isText(new_password)) {
    return res.status(400).json({ error: "Current and new password are required" });
  }

  if (new_password.length < 4) {
    return res.status(400).json({ error: "Password must be at least 4 characters" });
  }

  // req.auth.sub is the user PK from the JWT
  const userId = req.auth.userId;
  // The person's own act: not while someone is viewing as them (that session
  // would spend THEIR tries, and the audit row would not name who tried).
  if (req.auth.viewAs || req.auth.impersonator) {
    return res.status(403).json({ error: "A password can be changed only by its owner, signed in as themselves." });
  }
  try {
    const me = await personWithHash(req.db, { user: userId }, ["user", "password_version"]);

    if (!me || !me.password_hash) {
      return res.status(400).json({ error: "Account not found" });
    }

    // The shared check (lib/ownPassword.js): ten tries per person per fifteen
    // minutes across every route that asks for the current password. A wrong
    // one is a 403 — the shell reads a 401 as an expired sign-in — and audited.
    const pw = await verifyOwnPassword(req, me, current_password);
    if (pw === "limited") {
      return res.status(429).json({ error: "Too many tries. Wait 15 minutes." });
    }
    if (pw !== "ok") {
      await auditOwn(req, me, "password_change_refused", { reason: "bad_password" });
      return res.status(403).json({ error: "Current password is incorrect" });
    }

    const hash = await bcrypt.hash(new_password, BCRYPT_ROUNDS);

    // One transaction (lib/mcpOauthUserRevoke.js setPassword): the new hash,
    // any reset link already sent cleared, password_version + 1, and the
    // AI-app connections made under the old password ended. A failure
    // leaves the old password.
    // The write holds only if the password just verified is still the one in
    // place: another change that finished meanwhile is not overwritten.
    const set = await setPassword(req, userId, hash, { version: Number(me.password_version) || 0 });
    if (!set.found) {
      return res.status(409).json({ error: "Your password was changed while this was in progress. Sign in again and retry." });
    }
    await auditOwn(req, me, "password_changed", {});   // never the value

    res.json({ status: "success", message: "Password changed successfully." });

  } catch (err) {
    console.error("change-password error:", err);
    res.status(500).json({ error: "Failed to change password" });
  }
});

module.exports = router;