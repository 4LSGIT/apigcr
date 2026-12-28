// routes/admin.users.js
//
/**
 * User Management — superuser-only CRUD for the `users` table.
 * Auto-mounts (routes/). UI: public/users.html (index.html → Admin tab).
 *
 *   GET   /api/admin/users                    — list all users (secrets stripped,
 *                                               has_password / has_hash / reset_pending flags)
 *   POST  /api/admin/users                    — create user (optional initial password)
 *   PATCH /api/admin/users/:id                — edit whitelisted fields (incl. user_auth, roles)
 *   POST  /api/admin/users/:id/set-password   — set/reset a user's password
 *   POST  /api/admin/users/:id/disable        — user_auth='disabled', wipe passwords + reset token
 *   POST  /api/admin/users/:id/enable         — user_auth='authorized' (password must be re-set)
 *
 * All endpoints: superuserOnlyFor('users') — JWT-only, `su` role (lib/auth.superuser),
 * rate-limited, rejections audited. All mutations write an admin_audit_log row
 * (tool='users'); password values are never logged.
 *
 * NO DELETE ENDPOINT — user rows are referenced by tasks, campaigns, logs,
 * assets, appts, etc. "Removing" a user means disabling them.
 *
 * A password is stored only as its bcrypt hash. The hash and the reset link
 *   are read and written through lib/userSecrets.js; no statement here names
 *   them. `has_password` in the list is the hash's presence (the page's flag,
 *   kept under its old name).
 *
 * ACCESS (ref/ACCESS_CONTROL_DESIGN.md §2.2, §2.4–2.5):
 *   user_auth is login status only:
 *     'authorized' — may log in
 *     'disabled'   — cannot log in (login requires user_auth LIKE 'authorized%')
 *   Authorization is users.roles (SET; ROLE_MEMBERS below). Accepted as an
 *   array or csv, validated against the SET, written as csv in SET order.
 *   `su` (root) changes only from an SU caller — today every caller is one
 *   (superuserOnlyFor), so that check is the backstop for the day
 *   users.manage is delegated. Nobody removes their own `su`.
 *   A row may not BECOME a superuser — created as one, given `su`, re-enabled
 *   while holding it — nor a superuser's staff address change, while their
 *   forgotten-password link would be mailed somewhere YisraCase itself reads
 *   (resetRuleRefusal; ref/MCP_OAUTH_DESIGN.md R7). A disabled superuser has
 *   no password to set a recovery address with: take `su` off, enable, let
 *   them add one, give `su` back.
 *   Role changes reach the user's JWT at their next login (24h ceiling);
 *   DB-read checks (mailbox/archive SU bypass) see them immediately.
 *
 * KNOWN LIMITATIONS:
 *   - Disabling a user, or setting their password, ends their AI-app
 *     connections (lib/mcpOauthUserRevoke.js).
 *   - Disabling a user does NOT invalidate a JWT they already hold; tokens are
 *     good for up to 24h (user_auth is baked into the token at login).
 *     Bumping JWT_VERSION would force it, at the cost of logging everyone out.
 *   - `users.user` is TINYINT → hard cap of 127 ids ever issued.
 *   - User 0 (automations) is protected: no PATCH / set-password / disable.
 *
 * AI USERS (lib/userKind.js; ref/MCP_OAUTH_DESIGN.md §14): a row whose
 *   user_type is 2 stands for an AI job. The kind is set when the row is made
 *   and never by an edit: PATCH refuses a user_type that would turn a person
 *   into an AI user or back, and POST refuses to make one (making one is a
 *   later slice). An AI user is refused a password, an email, a default
 *   sender, a phone, allow_sms, does_appts, the summary-only task mode and
 *   the roles su / it / admin / attorney / form_dev (aiRowRefusal). Its one
 *   own field is ai_as_staff ("show as staff"), refused on any other row.
 */

const express = require('express');
const bcrypt  = require('bcrypt');
const router  = express.Router();
const { superuserOnlyFor, auditAdminAction, isSuperuser, rowIsSuperuser } = require('../lib/auth.superuser');
const { norm, superuserResetInside } = require('../lib/resetAddress');
const { endConnections, setPassword } = require('../lib/mcpOauthUserRevoke');
const { credentialFlags, createCredentials, clearCredentials, clearResetLink } = require('../lib/userSecrets');
const { withTransaction } = require('../lib/withTransaction');

const TOOL = 'users';
const BCRYPT_ROUNDS = 12;
const MIN_PASSWORD_LEN = 4; // matches auth.password.js / auth.login.js conventions

const ALLOWED_AUTH = ['authorized', 'disabled'];

// users.roles SET members (lib/capabilities); writes are normalized to this order.
const { ROLE_MEMBERS } = require('../lib/capabilities');
const { cleanMode } = require('../lib/taskEmailMode');
const { nameFieldsFromBody } = require('../lib/staffName');
const userKind = require('../lib/userKind');
const DEFAULT_ROLES = 'staff';

// Fields an SU may edit via PATCH. task_remind_freq / freebusy_calendar_ids
// deliberately excluded (own tools / DB console). task_email_mode is in, like
// allow_sms: refused as 'digest' while the user has no Task Reminder Day.
const PATCH_WHITELIST = [
  'username', 'user_fname', 'user_lname', 'user_name', 'user_real_name',
  'user_initials', 'user_auth', 'user_type', 'email', 'phone',
  'default_phone', 'default_email', 'allow_sms', 'does_appts',
  'ringcentral', 'user_gcal_id', 'roles', 'task_email_mode',
  'user_title', 'user_pname', 'user_name_style', 'ai_as_staff',
];

// What an AI user may not be given (AI USERS above). `clean` is the validated
// edit; a key it leaves out is not being written. Emptying a field is allowed.
// Returns null, or the plain reason.
const AI_NO_VALUE = [
  ['email', 'an email address'], ['default_email', 'a default sender'],
  ['phone', 'a phone number'], ['default_phone', 'a default phone line'],
  ['allow_sms', 'text messages'], ['does_appts', 'appointments'],
];
function aiRowRefusal(clean) {
  for (const [k, what] of AI_NO_VALUE) {
    if (clean[k]) return `An AI user cannot have ${what}`;
  }
  if (clean.task_email_mode === 'digest') return 'An AI user is sent no task emails, so it has no summary';
  if (clean.roles !== undefined) {
    const bad = rolesOf(clean.roles).filter(r => userKind.AI_REFUSED_ROLES.includes(r));
    if (bad.length) return `An AI user cannot hold the role${bad.length > 1 ? 's' : ''} ${bad.join(', ')}`;
  }
  return null;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function reqMeta(req) {
  return {
    tool: TOOL,
    userId: req.auth?.userId ?? null,
    username: req.auth?.username ?? null,
    route: req.originalUrl,
    method: req.method,
    ip: req.headers['x-forwarded-for']?.split(',').shift() || req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'] || 'unknown',
  };
}

function audit(req, status, details) {
  auditAdminAction(req.db, { ...reqMeta(req), status, details })
    .catch(err => console.error('[admin.users] audit log failed:', err.message));
}

/** Normalize a phone to 10 digits or null. Returns undefined on invalid. */
function normPhone(v) {
  if (v == null || String(v).trim() === '') return null;
  const digits = String(v).replace(/\D/g, '');
  return digits.length === 10 ? digits : undefined;
}

/** users.roles csv (as mysql2 returns a SET) → array. */
function rolesOf(csv) {
  return String(csv || '').split(',').map(r => r.trim()).filter(Boolean);
}

/** Login status class: anything starting 'authorized' is 'authorized'. */
function authStatus(v) {
  return String(v || '').startsWith('authorized') ? 'authorized' : String(v || '');
}

/**
 * Parse + validate a roles value (array of names, or csv string).
 * Returns { csv } normalized to SET order, or { error }.
 */
function parseRoles(v) {
  let list;
  if (Array.isArray(v)) list = v;
  else if (typeof v === 'string') list = v.split(',');
  else return { error: 'roles must be an array or a comma-separated string' };
  const names = [];
  for (const r of list) {
    if (typeof r !== 'string') return { error: 'roles must contain role names' };
    const t = r.trim();
    if (t) names.push(t);
  }
  const bad = names.filter(r => !ROLE_MEMBERS.includes(r));
  if (bad.length) {
    return { error: `unknown role(s): ${bad.join(', ')} (allowed: ${ROLE_MEMBERS.join(', ')})` };
  }
  return { csv: ROLE_MEMBERS.filter(r => names.includes(r)).join(',') };
}

/**
 * The su rules for a roles write (design §2.2: granting root is root-grade;
 * no self-service lock-out). Pure — callers pass the caller's req.auth, the
 * target id (null on create), and the before/after csvs.
 * Returns null when allowed, else { status, message }.
 */
function roleChangeRefusal(auth, targetId, oldCsv, newCsv) {
  const hadSu = rolesOf(oldCsv).includes('su');
  const getsSu = rolesOf(newCsv).includes('su');
  if (hadSu !== getsSu && !isSuperuser(auth)) {
    return { status: 403, message: 'Only a superuser can grant or revoke the su role' };
  }
  if (targetId != null && targetId === auth?.userId && hadSu && !getsSu) {
    return { status: 400, message: 'You cannot remove your own su role' };
  }
  return null;
}

// R7 (ref/MCP_OAUTH_DESIGN.md §7): a superuser's forgotten-password link must
// be mailed somewhere YisraCase does not itself read. Checked at each
// ELEVATION — the row becoming a superuser (created as one, given `su`,
// re-enabled while holding it) — and whenever a superuser's staff address
// changes. `before` is the row as stored (null on create), `after` the row as
// it would be. A superuser already on firm mail is not refused an unrelated
// edit: the rule bites when something that decides it moves.
const RESET_RULE = 'A superuser\'s forgotten-password link must go somewhere outside the firm\'s mail. '
  + 'This person\'s would go to an address YisraCase itself reads. They add a recovery address themselves '
  + '(My Settings → Password recovery) — then try again.';
// A disabled person cannot sign in to add one, so the enable refusal says the way round.
const ENABLE_RULE = 'This person is a superuser, and a superuser\'s forgotten-password link must go somewhere outside the firm\'s mail; '
  + 'theirs would go to an address YisraCase itself reads. Take the superuser role off, enable them and set them a password, let them add a recovery address '
  + '(My Settings → Password recovery), then give the role back.';
async function resetRuleRefusal(db, before, after) {
  const elevated = !rowIsSuperuser(before) && rowIsSuperuser(after);
  const moved = rowIsSuperuser(after) && !!before && norm(before.email) !== norm(after.email);
  if (!elevated && !moved) return null;
  return (await superuserResetInside(db, after)) ? { status: 400, code: 'reset_address', message: RESET_RULE } : null;
}

/**
 * Validate + normalize incoming user fields.
 * `fields` = raw body subset. `partial` = PATCH mode (only validate present keys).
 * Returns { ok, errors[], clean{} }.
 */
function validateFields(fields, { partial = false } = {}) {
  const errors = [];
  const clean = {};

  const has = k => Object.prototype.hasOwnProperty.call(fields, k);
  const str = k => (fields[k] == null ? '' : String(fields[k]).trim());

  // Required-on-create text fields with max lengths (column limits)
  const reqText = [
    ['username',      50],
    ['user_fname',    20],
    ['user_lname',    50],
    ['user_initials',  3],
  ];
  for (const [k, max] of reqText) {
    if (!partial || has(k)) {
      const v = str(k);
      if (!v) errors.push(`${k} is required`);
      else if (v.length > max) errors.push(`${k} exceeds ${max} characters`);
      else clean[k] = v;
    }
  }

  // Optional text fields with max lengths
  const optText = [
    ['user_name',       20],
    ['user_real_name',  64],
    ['email',           50],
    ['default_email',  255],
    ['user_gcal_id',   255],
  ];
  for (const [k, max] of optText) {
    if (!partial || has(k)) {
      const v = str(k);
      if (v.length > max) errors.push(`${k} exceeds ${max} characters`);
      else clean[k] = v || null;
    }
  }

  // Phones — char(10)
  for (const k of ['phone', 'default_phone']) {
    if (!partial || has(k)) {
      const p = normPhone(fields[k]);
      if (p === undefined) errors.push(`${k} must be 10 digits`);
      else clean[k] = p;
    }
  }

  // user_auth
  if (!partial || has('user_auth')) {
    const v = str('user_auth') || (partial ? '' : 'authorized');
    if (!ALLOWED_AUTH.includes(v)) {
      errors.push(`user_auth must be one of: ${ALLOWED_AUTH.join(', ')}`);
    } else clean.user_auth = v;
  }

  // roles — SET members; create defaults to staff
  if (!partial || has('roles')) {
    const r = has('roles') ? parseRoles(fields.roles) : { csv: DEFAULT_ROLES };
    if (r.error) errors.push(r.error);
    else clean.roles = r.csv;
  }

  // user_type — tinyint(1), default 1
  if (!partial || has('user_type')) {
    const n = has('user_type') ? Number(fields.user_type) : 1;
    if (!Number.isInteger(n) || n < 0 || n > 9) errors.push('user_type must be a small integer');
    else clean.user_type = n;
  }

  // Boolean-ish tinyints
  for (const k of ['allow_sms', 'does_appts', 'ringcentral']) {
    if (!partial || has(k)) {
      clean[k] = fields[k] ? 1 : 0;
    }
  }

  // ai_as_staff ("show as staff", lib/userKind) — edit only, and only on an
  // AI user (the PATCH route judges the row). A real boolean or 0 / 1: a
  // string would be truthy whatever it says.
  if (has('ai_as_staff')) {
    const v = fields.ai_as_staff;
    if (v === true || v === 1) clean.ai_as_staff = 1;
    else if (v === false || v === 0) clean.ai_as_staff = 0;
    else errors.push('ai_as_staff must be true or false');
  }

  // user_title / user_pname / user_name_style (lib/staffName) — edit only, like
  // task_email_mode below: a new user starts greeted by first name.
  const names = nameFieldsFromBody(fields);
  if (names.error) errors.push(names.error);
  else Object.assign(clean, names.values);

  // task_email_mode (lib/taskEmailMode) — edit only: the POST insert does not
  // list it, so a new user starts at NULL (every email).
  if (has('task_email_mode')) {
    const m = cleanMode(fields.task_email_mode);
    if (m.error) errors.push(m.error);
    else clean.task_email_mode = m.value;
  }

  // Create-mode fallbacks (user_name / user_real_name from fname+lname)
  if (!partial && !errors.length) {
    if (!clean.user_name) {
      clean.user_name = `${clean.user_fname} ${clean.user_lname}`.slice(0, 20).trim();
    }
    if (!clean.user_real_name) {
      clean.user_real_name = `${clean.user_fname} ${clean.user_lname}`.slice(0, 64).trim();
    }
  }

  return { ok: errors.length === 0, errors, clean };
}

/** Reject bad :id params. Returns integer id or null (response already sent). */
function parseId(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 0) {
    res.status(400).json({ status: 'error', message: 'invalid user id' });
    return null;
  }
  if (id === 0) {
    // Automations account — managed via DB console only.
    res.status(403).json({ status: 'error', message: 'user 0 (automations) cannot be managed here' });
    return null;
  }
  return id;
}

async function usernameTaken(db, username, excludeId = null) {
  const [rows] = await db.query(
    'SELECT user FROM users WHERE username = ?' + (excludeId != null ? ' AND user != ?' : '') + ' LIMIT 1',
    excludeId != null ? [username, excludeId] : [username]
  );
  return rows.length > 0;
}

// ── GET list ─────────────────────────────────────────────────────────────────

router.get('/api/admin/users', ...superuserOnlyFor(TOOL), async (req, res) => {
  try {
    const [rows] = await req.db.query(
      `SELECT user, username, user_name, user_real_name, user_fname, user_lname,
              user_initials, user_auth, roles, user_type, ai_as_staff, email, phone,
              default_phone, default_email, allow_sms, does_appts, ringcentral,
              user_gcal_id, task_email_mode, user_title, user_pname, user_name_style
       FROM users
       ORDER BY user ASC`
    );
    const flags = await credentialFlags(req.db);
    const users = rows.map(r => {
      const { has_hash = false, reset_pending = false } = flags.get(r.user) || {};
      // ai / as_staff (lib/userKind): booleans; the stored column is not sent.
      const { ai_as_staff, ...row } = r;
      return { ...row, ...userKind.flagsOf(r), has_password: has_hash, has_hash, reset_pending };
    });
    res.json({ status: 'success', users });
  } catch (err) {
    console.error('GET /api/admin/users error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch users' });
  }
});

// ── POST create ──────────────────────────────────────────────────────────────

router.post('/api/admin/users', ...superuserOnlyFor(TOOL), async (req, res) => {
  const body = req.body || {};
  const { ok, errors, clean } = validateFields(body, { partial: false });
  if (!ok) return res.status(400).json({ status: 'error', message: errors.join('; ') });

  // The kind is set when the row is made, and this route makes people only.
  if (userKind.isAi(clean)) {
    return res.status(400).json({ status: 'error', message: 'An AI user cannot be created here' });
  }

  const refusal = roleChangeRefusal(req.auth, null, '', clean.roles);
  if (refusal) return res.status(refusal.status).json({ status: 'error', message: refusal.message });

  const password = body.password == null ? '' : String(body.password);
  if (password && password.length < MIN_PASSWORD_LEN) {
    return res.status(400).json({ status: 'error', message: `Password must be at least ${MIN_PASSWORD_LEN} characters` });
  }

  try {
    if (await usernameTaken(req.db, clean.username)) {
      return res.status(409).json({ status: 'error', message: `Username "${clean.username}" already exists` });
    }

    // A new account has no recovery address yet, so a superuser cannot be
    // CREATED on a firm address: create them as staff, they add a recovery
    // address, then they are given `su`.
    const rule = await resetRuleRefusal(req.db, null, { user_auth: clean.user_auth, roles: clean.roles, email: clean.email, recovery_email: null });
    if (rule) {
      audit(req, 'user_create_refused', { reason: rule.code, username: clean.username });
      return res.status(rule.status).json({ status: 'error', code: rule.code, message: rule.message });
    }

    const hash = password ? await bcrypt.hash(password, BCRYPT_ROUNDS) : null;

    // Every NOT NULL column supplied explicitly — the session sql_mode is
    // relaxed but we don't lean on implicit defaults here. One exception, on
    // purpose (ui-custom S5e-3): the retired custom-tab column is no longer
    // named, so this INSERT works before and after
    // scripts/uiCustomS5e3DropCustomTab.js drops it. Until then the relaxed
    // mode fills it with its implicit default, the JSON null scalar — what
    // this INSERT wrote explicitly before (measured on 8.4.11).
    // One transaction with the person's credentials row: a create that fails
    // leaves nobody behind, so it can simply be tried again.
    const r = await withTransaction(req.db, async (conn) => {
      const [ins] = await conn.query(
        `INSERT INTO users
         (username, user_type, user_real_name, user_name, user_fname, user_lname,
          user_initials, user_auth, roles, email, phone, default_phone, default_email,
          allow_sms, ringcentral, does_appts, user_gcal_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          clean.username, clean.user_type, clean.user_real_name, clean.user_name,
          clean.user_fname, clean.user_lname, clean.user_initials, clean.user_auth,
          clean.roles, clean.email, clean.phone, clean.default_phone, clean.default_email,
          clean.allow_sms, clean.ringcentral, clean.does_appts, clean.user_gcal_id,
        ]
      );
      await createCredentials(conn, ins.insertId, hash);
      return ins;
    });

    audit(req, 'user_created', {
      new_user_id: r.insertId,
      username: clean.username,
      user_auth: clean.user_auth,
      roles: clean.roles,
      with_password: !!password,
    });
    res.json({ status: 'success', user: r.insertId, username: clean.username });
  } catch (err) {
    console.error('POST /api/admin/users error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to create user' });
  }
});

// ── PATCH edit ───────────────────────────────────────────────────────────────

router.patch('/api/admin/users/:id', ...superuserOnlyFor(TOOL), async (req, res) => {
  const id = parseId(req, res);
  if (id == null) return;

  const body = req.body || {};
  const fields = {};
  for (const k of PATCH_WHITELIST) {
    if (Object.prototype.hasOwnProperty.call(body, k)) fields[k] = body[k];
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ status: 'error', message: 'No editable fields provided' });
  }

  const { ok, errors, clean } = validateFields(fields, { partial: true });
  if (!ok) return res.status(400).json({ status: 'error', message: errors.join('; ') });

  try {
    const [[existing]] = await req.db.query(
      'SELECT user, username, user_type, user_auth, roles, task_remind_freq, email, recovery_email FROM users WHERE user = ?', [id]
    );
    if (!existing) return res.status(404).json({ status: 'error', message: 'User not found' });

    // AI USERS (header): the kind never changes by an edit, and an AI user is
    // refused what only a person has.
    const ai = userKind.isAi(existing);
    if (clean.user_type !== undefined && userKind.isAi(clean) !== ai) {
      return res.status(400).json({ status: 'error', message: ai
        ? 'An AI user cannot be turned into a person'
        : 'A person cannot be turned into an AI user' });
    }
    if (ai) {
      const no = aiRowRefusal(clean);
      if (no) return res.status(400).json({ status: 'error', message: no });
    } else if (clean.ai_as_staff) {
      return res.status(400).json({ status: 'error', message: 'Only an AI user can be shown as staff' });
    }

    // 'digest' with no Task Reminder Day would leave their automated tasks
    // unannounced (the summary is the only notice left).
    if (clean.task_email_mode === 'digest' && !existing.task_remind_freq) {
      return res.status(400).json({ status: 'error', message: 'Daily summary only needs at least one Task Reminder Day — the user sets them in My Settings' });
    }

    // Guardrail: you can't change your own access level. Compared as login
    // status, so a row still holding the legacy 'authorized - SU' string
    // (until the A2b collapse runs) saves as 'authorized' rather than 400ing.
    if (id === req.auth.userId &&
        clean.user_auth !== undefined &&
        authStatus(clean.user_auth) !== authStatus(existing.user_auth)) {
      return res.status(400).json({ status: 'error', message: 'You cannot change your own access level' });
    }

    if (clean.roles !== undefined) {
      const refusal = roleChangeRefusal(req.auth, id, existing.roles, clean.roles);
      if (refusal) return res.status(refusal.status).json({ status: 'error', message: refusal.message });
    }

    if (clean.username !== undefined && clean.username !== existing.username) {
      if (await usernameTaken(req.db, clean.username, id)) {
        return res.status(409).json({ status: 'error', message: `Username "${clean.username}" already exists` });
      }
    }

    const rule = await resetRuleRefusal(req.db, existing, {
      user_auth: clean.user_auth !== undefined ? clean.user_auth : existing.user_auth,
      roles: clean.roles !== undefined ? clean.roles : existing.roles,
      email: clean.email !== undefined ? clean.email : existing.email,
      recovery_email: existing.recovery_email,
    });
    if (rule) {
      audit(req, 'user_update_refused', { reason: rule.code, target_user_id: id });
      // The Edit form enables too (it always sends user_auth): same way round.
      const wasOff = !String(existing.user_auth || '').startsWith('authorized');
      return res.status(rule.status).json({ status: 'error', code: rule.code, message: wasOff ? ENABLE_RULE : rule.message });
    }

    // Disabled through the Edit form: the same end as the Disable button's —
    // the connections first, then (below) the hash and any reset link cleared
    // and password_version + 1, in one transaction with the edit.
    const disabling = clean.user_auth !== undefined && authStatus(clean.user_auth) !== 'authorized' && authStatus(existing.user_auth) === 'authorized';
    if (disabling) {
      await endConnections(req, id, 'user_disabled');
    }

    const keys = Object.keys(clean);
    const sets = keys.map(k => `\`${k}\` = ?`).join(', ');
    const vals = keys.map(k => clean[k]);
    // A reset link already mailed to the old staff address dies with the
    // change — moving someone off an address is often WHY it is changed.
    const clearsReset = disabling || (clean.email !== undefined && norm(clean.email) !== norm(existing.email));
    const write = (db) => db.query(`UPDATE users SET ${sets} WHERE user = ?`, [...vals, id]);
    if (clearsReset) {
      await withTransaction(req.db, async (conn) => {
        await write(conn);
        if (disabling) await clearCredentials(conn, id);
        else await clearResetLink(conn, id);
      });
    }
    else await write(req.db);

    audit(req, 'user_updated', { target_user_id: id, changed: clean });
    res.json({ status: 'success', user: id, updated: keys });
  } catch (err) {
    console.error(`PATCH /api/admin/users/${id} error:`, err);
    res.status(500).json({ status: 'error', message: 'Failed to update user' });
  }
});

// ── POST set-password ────────────────────────────────────────────────────────

router.post('/api/admin/users/:id/set-password', ...superuserOnlyFor(TOOL), async (req, res) => {
  const id = parseId(req, res);
  if (id == null) return;

  const password = req.body?.password == null ? '' : String(req.body.password);
  if (password.length < MIN_PASSWORD_LEN) {
    return res.status(400).json({ status: 'error', message: `Password must be at least ${MIN_PASSWORD_LEN} characters` });
  }

  try {
    // An AI user never signs in (lib/userSecrets.js would store nothing for it).
    const [[target]] = await req.db.query('SELECT user, user_type FROM users WHERE user = ?', [id]);
    if (!target) return res.status(404).json({ status: 'error', message: 'User not found' });
    if (userKind.isAi(target)) {
      return res.status(400).json({ status: 'error', message: 'An AI user cannot have a password' });
    }

    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    // One transaction (lib/mcpOauthUserRevoke.js setPassword): the new hash,
    // any reset link cleared, password_version + 1, and the AI-app
    // connections made under the old password ended.
    const r = await setPassword(req, id, hash);
    if (!r.found) return res.status(404).json({ status: 'error', message: 'User not found' });

    audit(req, 'password_set', { target_user_id: id }); // never log the value
    res.json({ status: 'success', user: id, message: 'Password set' });
  } catch (err) {
    console.error(`POST /api/admin/users/${id}/set-password error:`, err);
    res.status(500).json({ status: 'error', message: 'Failed to set password' });
  }
});

// ── POST disable / enable ────────────────────────────────────────────────────

router.post('/api/admin/users/:id/disable', ...superuserOnlyFor(TOOL), async (req, res) => {
  const id = parseId(req, res);
  if (id == null) return;
  if (id === req.auth.userId) {
    return res.status(400).json({ status: 'error', message: 'You cannot disable your own account' });
  }

  try {
    // Their AI-app connections end with the account (first: see set-password).
    await endConnections(req, id, 'user_disabled');
    // Wipe the password hash: kills future JWT logins for this user.
    // NOTE: a JWT the user already holds remains valid up to 24h.
    const r = await withTransaction(req.db, async (conn) => {
      const [w] = await conn.query(
        "UPDATE users SET user_auth = 'disabled' WHERE user = ?", [id]
      );
      if (w.affectedRows) await clearCredentials(conn, id);
      return w;
    });
    if (!r.affectedRows) return res.status(404).json({ status: 'error', message: 'User not found' });

    audit(req, 'user_disabled', { target_user_id: id });
    res.json({ status: 'success', user: id, message: 'User disabled (existing sessions may persist up to 24h)' });
  } catch (err) {
    console.error(`POST /api/admin/users/${id}/disable error:`, err);
    res.status(500).json({ status: 'error', message: 'Failed to disable user' });
  }
});

router.post('/api/admin/users/:id/enable', ...superuserOnlyFor(TOOL), async (req, res) => {
  const id = parseId(req, res);
  if (id == null) return;

  try {
    // Re-enabling someone who holds `su` makes them a superuser again.
    const [[existing]] = await req.db.query(
      'SELECT user, user_type, user_auth, roles, email, recovery_email FROM users WHERE user = ?', [id]
    );
    if (!existing) return res.status(404).json({ status: 'error', message: 'User not found' });
    const rule = await resetRuleRefusal(req.db, existing, { ...existing, user_auth: 'authorized' });
    if (rule) {
      audit(req, 'user_enable_refused', { reason: rule.code, target_user_id: id });
      return res.status(rule.status).json({ status: 'error', code: rule.code, message: ENABLE_RULE });
    }

    const [r] = await req.db.query(
      "UPDATE users SET user_auth = 'authorized' WHERE user = ?", [id]
    );
    if (!r.affectedRows) return res.status(404).json({ status: 'error', message: 'User not found' });

    audit(req, 'user_enabled', { target_user_id: id });
    res.json({ status: 'success', user: id, message: 'User enabled — set a password before they can log in' });
  } catch (err) {
    console.error(`POST /api/admin/users/${id}/enable error:`, err);
    res.status(500).json({ status: 'error', message: 'Failed to enable user' });
  }
});

module.exports = router;
module.exports.parseRoles = parseRoles; // exported for tests
module.exports.roleChangeRefusal = roleChangeRefusal;
module.exports.ROLE_MEMBERS = ROLE_MEMBERS;
