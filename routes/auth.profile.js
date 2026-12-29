// routes/auth.profile.js
//
/**
 * User Profile Route
 * ----------------------------------------
 * POST /api/auth/update-profile   (JWT-protected)
 *
 * Replaces the legacy Pabbly-based updateUserInfo flow.
 * Updates user info fields and re-derives user_name and user_initials.
 *
 * Body:
 *   user_fname          string   required
 *   user_lname          string   required
 *   username            string   required
 *   email               string   required
 *   current_password    string   required ONLY when email changes (see "A change of staff address" below):
 *                                a staff login as yourself, the shared ten-tries limit (lib/ownPassword.js),
 *                                an admin_audit_log row, a notice to the old address and IT
 *   phone               string   optional (10-digit, or empty)
 *   allow_sms           0 | 1
 *   task_remind_freq    string   comma-separated days, or empty
 *   followup_digest_on    0 | 1                 (Follow-ups F3; written only when present)
 *   followup_digest_days  string | null         comma-separated days, '' = none, null = the firm default
 *   followup_digest_time  "HH:MM" | null        office time, null = the firm default
 *   task_email_mode       "all" | "digest"       (written only when present; lib/taskEmailMode)
 *   default_email         string | null         (written only when present) a configured sender the user may send from
 *                                               (mailboxService.staffEmailSendGate); the stored value, in any letter case, is left as it is and always accepted
 *   user_title, user_pname  string | null         (each written only when present; lib/staffName)
 *   user_name_style       "first" | "preferred" | "formal" | "full"  (ditto)
 *
 * A new name (first, last, or the display name they make) is refused when an
 * active AI user goes by it, and a new username when another row holds it:
 * both judged under the lock on users (lib/usersLock.js). A save that changes
 * neither takes no lock.
 *
 * Audited: a change of email (tool 'users': email_changed / email_change_refused).
 * TODO: audit-log the other profile changes via the upcoming jwtOrApiKey
 *       middleware logging once it lands.
 */

const express = require("express");
const router = express.Router();
const jwtOrApiKey = require("../lib/auth.jwtOrApiKey");
const { prefsFromBody } = require("../services/followupDigestService");
const { cleanMode } = require("../lib/taskEmailMode");
const { nameFieldsFromBody, goesBy } = require("../lib/staffName");
const { norm, isOneAddress, superuserResetInside } = require("../lib/resetAddress");
const { verifyOwnPassword, auditOwn } = require("../lib/ownPassword");
const { personWithHash, clearResetLink } = require("../lib/userSecrets");
const userKind = require("../lib/userKind");
const { withTransaction } = require("../lib/withTransaction");
const usersLock = require("../lib/usersLock");
const { cfg } = require("../lib/firmConfig");
const { staffEmailSendGate } = require("../services/mailboxService");

const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

// The user row the save answers with: what is read is what is sent. Left out:
// the recovery address, password_version and the credentials
// (tests/ownAccountChanges.test.js: every users column is here or left out by name).
const PROFILE_COLUMNS = [
  "user", "username", "user_type", "user_real_name", "user_name", "user_fname", "user_lname", "user_initials",
  "user_auth", "roles", "email", "default_phone", "default_email", "phone", "allow_sms", "ringcentral",
  "task_remind_freq", "does_appts", "freebusy_calendar_ids", "user_gcal_id",
  "followup_digest_on", "followup_digest_days", "followup_digest_time", "task_email_mode",
  "user_title", "user_pname", "user_name_style",
];

// ─────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────

/**
 * Derive display name from first + last name.
 * "Fred" + "Smith" → "Fred Smith"
 */
function deriveName(fname, lname) {
  return [fname, lname].filter(Boolean).join(" ").trim();
}

/**
 * Derive initials from all words in fname + lname.
 * "Fred Gred" + "Smith" → "FGS"
 * "Mary" + "Jane Doe" → "MJD"
 */
function deriveInitials(fname, lname) {
  const allWords = `${fname || ""} ${lname || ""}`.trim().split(/\s+/);
  return allWords
    .map(w => w.charAt(0).toUpperCase())
    .join("")
    .slice(0, 3); // column is varchar(3)
}

/**
 * Normalize phone: strip non-digits, must be exactly 10 or empty.
 * Returns cleaned 10-digit string or null.
 */
function normalizePhone(raw) {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 0) return null;
  if (digits.length !== 10) return false; // signals validation error
  return digits;
}


// ─────────────────────────────────────────
// POST /api/auth/update-profile
// ─────────────────────────────────────────
router.post("/api/auth/update-profile", jwtOrApiKey, async (req, res) => {
  const userId = req.auth.userId; // PK from JWT

  let {
    user_fname,
    user_lname,
    username,
    email,
    phone,
    allow_sms,
    task_remind_freq,
    default_email,
    default_phone
  } = req.body;

  // ── Validation ──
  if (!user_fname || !user_lname || !username || !email) {
    return res.status(400).json({ error: "First name, last name, username, and email are required" });
  }
  // TEXT before SQL (CLAUDE.md): a JSON array would reach the username lookup as a number.
  if (![user_fname, user_lname, username, email].every((v) => typeof v === "string")) {
    return res.status(400).json({ error: "First name, last name, username, and email must be text" });
  }
  // ONE value is judged, stored, audited and mailed about: trimmed, and no
  // longer than its column. The SQL mode is relaxed, so MySQL cuts a long
  // value to fit without a word — an address padded with leading spaces
  // compared equal to the stored one here and was stored with its END cut
  // off, a different address (…@firm.com → …@firm.co), with no password
  // asked (P1a-3c review). Nothing that MySQL would shorten gets that far.
  username = username.trim();
  email = email.trim();
  if (!username || !email) {
    return res.status(400).json({ error: "First name, last name, username, and email are required" });
  }
  for (const [label, v, max] of [["First name", user_fname, 20], ["Last name", user_lname, 50], ["Username", username, 50], ["Email", email, 50]]) {
    if (v.length > max) return res.status(400).json({ error: `${label} is too long (${max} characters at most)` });
  }

  const sms = allow_sms === 1 || allow_sms === "1" ? 1 : 0;

  const normalizedPhone = normalizePhone(phone);
  if (normalizedPhone === false) {
    return res.status(400).json({ error: "Phone number must be exactly 10 digits" });
  }

  if (sms === 1 && !normalizedPhone) {
    return res.status(400).json({ error: "Phone number is required when SMS reminders are enabled" });
  }

  try {
    // ── Check username uniqueness (if changed) ──
    const currentUser = await personWithHash(req.db, { user: userId },
      ["user", "username", "user_type", "task_email_mode", "user_auth", "roles", "email", "recovery_email", "default_email",
       "user_name", "user_fname", "user_lname"]);

    if (!currentUser) {
      return res.status(404).json({ error: "User not found" });
    }
    // This form writes an email, a phone and reminder settings: none of them an AI user's (lib/userKind.js).
    if (userKind.isAi(currentUser)) {
      return res.status(400).json({ error: "An AI user has no profile to edit" });
    }

    if (username !== currentUser.username) {
      const [existing] = await req.db.query(
        "SELECT user FROM users WHERE username = ? AND user != ?",
        [username, userId]
      );
      if (existing.length) {
        return res.status(409).json({ error: "That username is already taken" });
      }
    }

    // ── Derive computed fields ──
    const user_name = deriveName(user_fname, user_lname);
    const user_initials = deriveInitials(user_fname, user_lname);

    // Normalize task_remind_freq: comma-separated day names or empty string
    // Column is SET type, so MySQL expects comma-separated or empty
    const freq = task_remind_freq || "";

    // ── Follow-ups digest (F3) ── each key written only when present, like the
    // defaults below: an old cached client must not switch anyone's digest off.
    const digest = prefsFromBody(req.body);
    if (digest.error) {
      return res.status(400).json({ error: digest.error });
    }

    // ── Title / preferred name / how to greet me ── same back-compat rule.
    const names = nameFieldsFromBody(req.body);
    if (names.error) {
      return res.status(400).json({ error: names.error });
    }

    // ── Task email mode ── written only when present (same back-compat rule).
    const hasTaskMode = 'task_email_mode' in req.body;
    const taskMode = hasTaskMode ? cleanMode(req.body.task_email_mode) : null;
    if (taskMode && taskMode.error) {
      return res.status(400).json({ error: taskMode.error });
    }
    // 'digest' with no summary day would leave automated tasks unannounced —
    // judged on the mode this save leaves in place, sent or stored.
    const modeAfter = hasTaskMode ? taskMode.value : currentUser.task_email_mode;
    if (modeAfter === 'digest' && !freq) {
      return res.status(400).json({ error: "Daily summary only needs at least one Task Reminder Day" });
    }

    // ── Default senders (self-service) ──
    // These only preselect send pickers — they grant no permissions, which is
    // why self-service is safe. A default email must be a sender the user may
    // send from (E1b), except the one already stored: a page that sends it back
    // with the other fields never fails on it. Signature EDIT rights are deliberately NOT
    // derived from default_email (see routes/api.mySignatures.js) — they
    // anchor to the SU-assigned email_credentials.owner_user instead.
    //
    // BACK-COMPAT: columns are written ONLY when their key is present in the
    // body. A caller that never heard of these fields (old cached client,
    // other integrations) must not silently NULL a user's defaults.
    const hasDefEmail = 'default_email' in req.body;
    const hasDefPhone = 'default_phone' in req.body;
    let defEmail = hasDefEmail ? (default_email || null) : undefined;
    const defPhone = hasDefPhone
      ? (default_phone ? String(default_phone).replace(/\D/g, "").slice(-10) : null)
      : undefined;
    // TEXT before SQL (CLAUDE.md): [0] would match nearly every sender.
    if (defEmail && typeof defEmail !== "string") {
      return res.status(400).json({ error: "Default email must be text" });
    }
    // The stored one in other letter case (the page shows the sender's own spelling) is unchanged too.
    if (defEmail && currentUser.default_email && asciiLower(defEmail) === asciiLower(currentUser.default_email)) {
      defEmail = currentUser.default_email;
    } else if (defEmail) {
      const gate = await staffEmailSendGate(req.db, userId, defEmail);
      // bulk = a marketing transport (YisraMail T1): never a default sender.
      if (gate.unknown || (gate.ok && gate.sender.bulk)) {
        return res.status(400).json({ error: "Default email must be one of the configured sending addresses" });
      }
      if (!gate.ok) return res.status(gate.status).json({ error: gate.message });
      defEmail = gate.sender.email;
    }
    if (defPhone) {
      const [[line]] = await req.db.query(
        "SELECT id FROM phone_lines WHERE phone_number = ? AND active = 1 LIMIT 1",
        [defPhone]
      );
      if (!line) {
        return res.status(400).json({ error: "Default SMS line must be one of the active phone lines" });
      }
    }

    // ── A change of staff address ── (ref/MCP_OAUTH_DESIGN.md R7)
    // Until a recovery address is set, the staff address is where a
    // forgotten-password link is mailed — so whoever may change it may take
    // the account. It is therefore the person's own act: a staff login (no
    // machine key, not while viewing as someone else) and their CURRENT
    // password in the same request, audited, and told to the old address
    // and IT. A change of letter case alone moves nothing and needs none.
    // The password is asked after every refusal that does not depend on it,
    // so a form with some other mistake in it never spends one of the ten
    // tries; only the superuser rule comes after, so that it is told to
    // nobody who has not shown the password.
    const emailChanged = norm(email) !== norm(currentUser.email);
    if (emailChanged) {
      const a = req.auth || {};
      if (a.type !== "jwt" || a.viewAs || a.impersonator) {
        return res.status(403).json({ error: "Your email address can be changed only by you, signed in as yourself.", code: "login_required" });
      }
      // A new address is one plain address: the reset link is mailed to it as stored.
      if (!isOneAddress(email)) {
        return res.status(400).json({ error: "Enter one plain email address.", code: "bad_address" });
      }
      const pw = await verifyOwnPassword(req, currentUser, req.body.current_password);
      if (pw === "limited") return res.status(429).json({ error: "Too many tries. Wait 15 minutes.", code: "slow_down" });
      if (pw === "missing") return res.status(400).json({ error: "Enter your current password to change your email address.", code: "password_required" });
      if (pw !== "ok") {
        await auditOwn(req, currentUser, "email_change_refused", { reason: "bad_password" });
        return res.status(403).json({ error: "That is not your current password.", code: "bad_password" });
      }
      // A superuser's reset must stay outside the firm's mail.
      if (await superuserResetInside(req.db, { ...currentUser, email })) {
        return res.status(400).json({
          error: "As a superuser, your forgotten-password link must go somewhere outside the firm's mail. Add a recovery address (My Settings → Password recovery) before changing to this address.",
          code: "reset_address",
        });
      }
    }

    // ── Update ── (defaults only when provided; see back-compat note above)
    // `email` is written only when it changes: a save that read the row
    // before someone else's change must not put the old address back.
    const sets = [
      "user_fname = ?", "user_lname = ?", "user_name = ?", "user_initials = ?",
      "username = ?", "phone = ?", "allow_sms = ?", "task_remind_freq = ?",
    ];
    const vals = [user_fname, user_lname, user_name, user_initials, username, normalizedPhone, sms, freq];
    if (emailChanged) { sets.push("email = ?"); vals.push(email); }
    if (hasDefEmail) { sets.push("default_email = ?"); vals.push(defEmail); }
    if (hasDefPhone) { sets.push("default_phone = ?"); vals.push(defPhone); }
    sets.push(...digest.sets); vals.push(...digest.vals);
    if (hasTaskMode) { sets.push("task_email_mode = ?"); vals.push(taskMode.value); }
    for (const [col, v] of Object.entries(names.values)) { sets.push(`${col} = ?`); vals.push(v); }
    vals.push(userId);
    const write = (db) => db.query(
      `UPDATE users SET ${sets.join(", ")} WHERE user = ?`,
      vals
    );
    // A new name or username is judged and written under THE LOCK
    // (lib/usersLock.js): a person does not take a name an active AI user
    // goes by, and a username is one row's. "New" is by the trimmed text, so
    // a stored leading or trailing space is not a change; a save that changes
    // neither is not judged and takes no lock.
    const stored = (v) => String(v === null || v === undefined ? "" : v).trim();
    const nameChanged = user_fname.trim() !== stored(currentUser.user_fname) || user_lname.trim() !== stored(currentUser.user_lname) ||
      user_name !== stored(currentUser.user_name);
    const usernameChanged = username !== currentUser.username;
    // A reset link already mailed to the old address dies with the change.
    if (emailChanged || nameChanged || usernameChanged) {
      const no = await withTransaction(req.db, async (conn) => {
        if (nameChanged || usernameChanged) {
          const rows = await usersLock.lockUsers(conn);
          if (usernameChanged && await usersLock.usernameTaken(conn, username, userId)) return [409, "That username is already taken"];
          if (nameChanged && usersLock.personNameClash(rows, userId, { user_fname, user_lname, user_name })) {
            return [409, "An AI user is using this name. Ask an admin to rename or disable it first."];
          }
        }
        await write(conn);
        if (emailChanged) await clearResetLink(conn, currentUser.user);
        return null;
      });
      if (no) return res.status(no[0]).json({ error: no[1] });
    }
    else await write(req.db);

    if (emailChanged) {
      await auditOwn(req, currentUser, "email_changed", { from: currentUser.email || null, to: email });
      // Post-commit, not awaited: the OLD address and IT are told.
      try { notifyEmailChanged(req.db, currentUser, email); } catch (err) { console.error("[update-profile] notice failed:", err && err.message); }
    }

    // ── Return the updated user row ── (PROFILE_COLUMNS: never a credential)
    const [[updated]] = await req.db.query(
      `SELECT ${PROFILE_COLUMNS.join(", ")} FROM users WHERE user = ?`,
      [userId]
    );

    res.json({
      status: "success",
      message: "Profile updated successfully",
      user: { ...updated, goes_by: goesBy(updated) }   // the shell's greeting
    });

  } catch (err) {
    if (usersLock.isBusy(err)) return res.status(503).json({ error: usersLock.BUSY_MESSAGE });
    console.error("update-profile error:", err);
    res.status(500).json({ error: "Failed to update profile" });
  }
});

function notifyEmailChanged(db, before, email) {
  const from = cfg("email_automations");
  if (!from) return;
  const text = [
    `The staff email address of the YisraCase account "${before.username}" was changed at ${new Date().toISOString()}.`,
    `It is now: ${email}`,
    "",
    "If this was not you, change your YisraCase password now and tell IT.",
  ].join("\n");
  const emailService = require("../services/emailService");   // lazy require (convention)
  const to = new Set([norm(before.email), norm(cfg("email_it"))].filter(Boolean));
  for (const addr of to) {
    emailService.sendEmail(db, { from, to: addr, subject: `Staff email address changed: ${before.username}`, text, sent_by: 0, purpose: 'reply' })   // the answer to the person's own act: sent on a closed day too (services/sendGate.js)
      .catch((err) => console.error("[update-profile] notice failed:", err && err.message));
  }
}

module.exports = router;
module.exports.PROFILE_COLUMNS = PROFILE_COLUMNS;   // for tests