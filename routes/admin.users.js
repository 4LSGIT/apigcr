// routes/admin.users.js
//
/**
 * User Management — superuser-only CRUD for the `users` table.
 * Auto-mounts (routes/). UI: public/users.html (index.html → Admin tab).
 *
 *   GET   /api/admin/users                    — list all users (secrets stripped,
 *                                               has_password / has_hash / reset_pending flags)
 *   POST  /api/admin/users                    — create user (optional initial password);
 *                                               { kind: 'ai', user_name, as_staff? } makes an AI user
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
 *   into an AI user or back, and a person's POST refuses user_type 2. An AI
 *   user is made by its own body, POST { kind: 'ai', user_name, as_staff? }
 *   (createAiUser): the caller gives a name and the switch, the server sets
 *   everything else, and any other field in the body is a 400 that names it.
 *   An AI user is refused a password, an email, a default sender, a phone,
 *   allow_sms, does_appts, RingCentral, a calendar and the summary-only task
 *   mode (aiRowRefusal). Its roles are 'staff' and no edit names them; its
 *   username, first, last and real name and its initials are the server's
 *   (they follow its name) and no edit names them either (aiFixedRefusal).
 *   Its one own field is ai_as_staff ("show as staff"), refused on any other
 *   row. At most userKind.AI_USER_CAP AI users are not disabled at once.
 *   Its user_secrets row is made with it, like everyone's, and holds no
 *   password: nothing signs in as it.
 *   Its NAME is narrow on purpose (userKind.aiNameOf) and is no active
 *   user's, by any of the names that user goes by (userKind.nameHolder): a
 *   name must not be mistakable for a colleague's.
 *
 * THE LOCK (lib/usersLock.js): users has no unique key but its id, so
 *   whatever must hold across requests — the cap, an active AI user's name
 *   being nobody else's, a username being one row's — is judged on the rows
 *   of users read FOR UPDATE in ONE transaction and written in that
 *   transaction, on that connection: every create, every enable, and every
 *   edit that names a name column, a username, or an authorized user_auth
 *   (whatever an earlier read said the row held: what the edit changes is
 *   decided on the locked row). Inside it nothing reads the pool. The wait
 *   for the lock is a few seconds; one that is not given answers 503.
 */

const express = require('express');
const bcrypt  = require('bcrypt');
const router  = express.Router();
const { superuserOnlyFor, auditAdminAction, isSuperuser, rowIsSuperuser } = require('../lib/auth.superuser');
const { norm, superuserResetInside } = require('../lib/resetAddress');
const { endConnections, setPassword } = require('../lib/mcpOauthUserRevoke');
const { credentialFlags, createCredentials, clearCredentials, clearResetLink } = require('../lib/userSecrets');
const { withTransaction } = require('../lib/withTransaction');
const usersLock = require('../lib/usersLock');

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
  ['ringcentral', 'RingCentral'], ['user_gcal_id', 'a calendar'],
];
function aiRowRefusal(clean) {
  for (const [k, what] of AI_NO_VALUE) {
    if (clean[k]) return `An AI user cannot have ${what}`;
  }
  if (clean.task_email_mode === 'digest') return 'An AI user is sent no task emails, so it has no summary';
  return null;
}

// What no edit of an AI user may NAME, whatever the value: its roles are
// fixed at 'staff', and these columns are the server's (the username is
// chosen when it is made; the rest follow its name). `body` is the request
// as it came.
const AI_FIXED = [
  ['roles', 'An AI user\'s roles are fixed and cannot be changed'],
  ['username', 'An AI user\'s username is set by YisraCase and cannot be changed'],
  ['user_real_name', 'An AI user\'s real name follows its name and cannot be changed by itself'],
  ['user_fname', 'An AI user\'s first name follows its name and cannot be changed by itself'],
  ['user_lname', 'An AI user has no last name'],
  ['user_initials', 'An AI user\'s initials follow its name and cannot be changed by themselves'],
];
function aiFixedRefusal(body) {
  for (const [k, message] of AI_FIXED) {
    if (Object.prototype.hasOwnProperty.call(body, k)) return message;
  }
  return null;
}

/** true / false / 1 / 0 → 1 / 0; anything else → null (a string would be truthy whatever it says). */
function switchValue(v) {
  if (v === true || v === 1) return 1;
  if (v === false || v === 0) return 0;
  return null;
}

// The whole body of an AI user's create. Anything else is refused by name.
const AI_CREATE_KEYS = ['kind', 'user_name', 'as_staff'];
// users.user is a signed tinyint.
const USER_ID_MAX = 127;
// 'ai-<n>' is tried for n = 1 … this; the table cannot hold that many rows.
const AI_USERNAME_TRIES = 200;
// THE LOCK and what is judged under it: lib/usersLock.js.
const { lockUsers, lockedRefusal, activeAiAmong, aiNameColumns, NAME_KEYS, CAP_MESSAGE, NAME_TAKEN, AI_HOLDS_NAME } = usersLock;

// ── helpers ──────────────────────────────────────────────────────────────────

// A lock that was not given (lib/usersLock.js): 503 and a plain sentence. true when answered.
function busyAnswer(err, res) {
  if (!usersLock.isBusy(err)) return false;
  res.status(503).json({ status: 'error', message: usersLock.BUSY_MESSAGE });
  return true;
}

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
    const sw = switchValue(v);
    if (sw === null) errors.push('ai_as_staff must be true or false');
    else clean.ai_as_staff = sw;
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

const { usernameTaken } = usersLock;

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
  // An AI user is made by its own body and nothing else: a body that names
  // `kind` is that body or a 400, and never falls through to a person's create.
  if (Object.prototype.hasOwnProperty.call(body, 'kind')) return createAiUser(req, res, body);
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
      // THE LOCK (header). The username is asked again here, where no other
      // create or edit can take it in between (the read above keeps the
      // order of the refusals and is not what decides). A person made active
      // is not given a name an active AI user goes by.
      const rows = await lockUsers(conn);
      if (await usernameTaken(conn, clean.username)) return { no: `Username "${clean.username}" already exists` };
      if (authStatus(clean.user_auth) === 'authorized') {
        const held = userKind.nameHolder(rows,
          [clean.user_name, clean.user_real_name, `${clean.user_fname} ${clean.user_lname}`], { only: userKind.isAi });
        if (held) return { no: AI_HOLDS_NAME(held) };
      }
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
    if (r.no) return res.status(409).json({ status: 'error', message: r.no });

    audit(req, 'user_created', {
      new_user_id: r.insertId,
      username: clean.username,
      user_auth: clean.user_auth,
      roles: clean.roles,
      with_password: !!password,
    });
    res.json({ status: 'success', user: r.insertId, username: clean.username });
  } catch (err) {
    if (busyAnswer(err, res)) return;
    console.error('POST /api/admin/users error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to create user' });
  }
});

// POST { kind: 'ai', user_name, as_staff? } — an AI user (AI USERS in the header).
//
// The caller gives the name and the switch. The server sets the rest:
// user_type AI, user_auth 'authorized', roles 'staff', no address, no phone,
// no sender, no calendar, every flag 0, a credentials row with no password;
// the name columns by aiNameColumns; the username 'ai-<n>', the lowest n no
// row holds.
//
// users.username has no unique key (the person's create checks, then
// inserts), so "free" is decided under THE LOCK (header): the only way two
// creates cannot both pick the same username, both pass the name check or
// both take the last place under the cap. The name, the cap, the id and the
// username are all judged on the locked rows, with no further read. The
// table holds at most 127 rows and the transaction is three statements. A
// create that is rolled back has still used up its id.
async function createAiUser(req, res, body) {
  const refuse = (status, message) => res.status(status).json({ status: 'error', message });
  if (body.kind !== 'ai') return refuse(400, "kind must be 'ai'");
  for (const k of Object.keys(body)) {
    if (!AI_CREATE_KEYS.includes(k)) return refuse(400, `An AI user cannot be given ${JSON.stringify(k.slice(0, 40))}: only user_name and as_staff`);
  }
  const named = userKind.aiNameOf(body.user_name);
  if (named.error) return refuse(400, named.error);
  const name = named.name;
  const asStaff = Object.prototype.hasOwnProperty.call(body, 'as_staff') ? switchValue(body.as_staff) : 0;
  if (asStaff === null) return refuse(400, 'as_staff must be true or false');
  const cols = aiNameColumns(name);

  try {
    const r = await withTransaction(req.db, async (conn) => {
      const rows = await lockUsers(conn);
      if (userKind.nameHolder(rows, [name])) return { no: [409, NAME_TAKEN(name)] };
      if (activeAiAmong(rows) >= userKind.AI_USER_CAP) return { no: [409, CAP_MESSAGE] };
      const NO_ID = { no: [409, `No user id is left: a firm holds at most ${USER_ID_MAX} users, and ids are not used twice`] };
      if (rows.some(u => Number(u.user) >= USER_ID_MAX)) return NO_ID;

      // The lowest 'ai-<n>' no row holds, by the same folding as a name (no
      // case, no accent), read off the locked rows.
      const taken = new Set(rows.map(u => userKind.nameKey(u.username)));
      let username = null;
      for (let n = 1; n <= AI_USERNAME_TRIES && !username; n++) {
        if (!taken.has(`ai-${n}`)) username = `ai-${n}`;
      }
      if (!username) return { no: [409, 'No username is free for an AI user'] };

      let ins;
      try {
        [ins] = await conn.query(
          `INSERT INTO users
           (username, user_type, user_real_name, user_name, user_fname, user_lname,
            user_initials, user_auth, roles, email, phone, default_phone, default_email,
            allow_sms, ringcentral, does_appts, user_gcal_id, ai_as_staff)
         VALUES (?, ?, ?, ?, ?, '', ?, 'authorized', 'staff', NULL, NULL, NULL, NULL, 0, 0, 0, NULL, ?)
        `,
          [username, userKind.AI, cols.user_real_name, name, cols.user_fname, cols.user_initials, asStaff]
        );
      } catch (err) {
        // The engine's own answer when the id counter is at the column's end:
        // a duplicate PRIMARY, or no value to read. The check above (a row at
        // 127, under the lock) is expected to answer first; users has no
        // other unique key, so a duplicate here can only be the id.
        if (err && (err.errno === 1062 || err.errno === 1467)) return NO_ID;
        throw err;
      }
      if (!Number.isInteger(ins.insertId) || ins.insertId <= 0 || ins.insertId > USER_ID_MAX) {
        throw new Error(`AI user insert returned id ${ins.insertId}`);
      }
      // The credentials row every user has, with no password in it (null is
      // written here, never a value from the request): nothing signs in as
      // an AI user, and lib/userSecrets.js stores no hash for one.
      await createCredentials(conn, ins.insertId, null);
      return { id: ins.insertId, username };
    });
    if (r.no) return refuse(r.no[0], r.no[1]);

    audit(req, 'user_created', {
      new_user_id: r.id,
      username: r.username,
      user_name: name,
      user_auth: 'authorized',
      roles: DEFAULT_ROLES,
      with_password: false,
      ai: true,
      as_staff: !!asStaff,
    });
    res.json({ status: 'success', user: r.id, username: r.username, user_name: name, ai: true, as_staff: !!asStaff });
  } catch (err) {
    if (busyAnswer(err, res)) return;
    console.error('POST /api/admin/users (AI user) error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to create user' });
  }
}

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
  const invalid = () => res.status(400).json({ status: 'error', message: errors.join('; ') });

  try {
    const [[existing]] = await req.db.query(
      'SELECT user, username, user_name, user_type, ai_as_staff, user_auth, roles, task_remind_freq, email, recovery_email FROM users WHERE user = ?', [id]
    );
    // What the general check refuses is a 400 whether or not the row exists.
    if (!existing) return ok ? res.status(404).json({ status: 'error', message: 'User not found' }) : invalid();

    // AI USERS (header). What no edit of an AI user may name is refused
    // first, in its own sentence, before the general check's (which names
    // columns). An AI user's name has its own rule and its own sentences
    // (below): when the name is the ONLY thing the general check refused,
    // that refusal is left to them. A person's is answered as before.
    const ai = userKind.isAi(existing);
    if (ai) {
      const fixed = aiFixedRefusal(body);
      if (fixed) return res.status(400).json({ status: 'error', message: fixed });
    }
    if (!ok && !(ai && errors.every(e => e.startsWith('user_name ')))) return invalid();

    // The kind never changes by an edit, and an AI user is refused what only
    // a person has.
    if (clean.user_type !== undefined && userKind.isAi(clean) !== ai) {
      return res.status(400).json({ status: 'error', message: ai
        ? 'An AI user cannot be turned into a person'
        : 'A person cannot be turned into an AI user' });
    }
    if (ai) {
      const no = aiRowRefusal(clean);
      if (no) return res.status(400).json({ status: 'error', message: no });
      // Its name: the create's own rule, read from the body as it came
      // (validateFields would read a list as its text); the normalised name
      // is the one stored. Whether it is free, and the columns that follow
      // it, are decided under the lock (lockedRefusal).
      if (Object.prototype.hasOwnProperty.call(body, 'user_name')) {
        const named = userKind.aiNameOf(body.user_name);
        if (named.error) return res.status(400).json({ status: 'error', message: named.error });
        clean.user_name = named.name;
      }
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

    // Asked here to keep the order of the refusals; decided under the lock.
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

    // A reset link already mailed to the old staff address dies with the
    // change — moving someone off an address is often WHY it is changed.
    const clearsReset = disabling || (clean.email !== undefined && norm(clean.email) !== norm(existing.email));
    // An edit that names a name, a username or an authorized user_auth is
    // judged and written under THE LOCK (header), whatever `existing` held:
    // that row was read before the lock and may have changed since. `clean`
    // may gain an AI user's name columns there, so the statement is built
    // when it is run.
    const locked = NAME_KEYS.some(k => clean[k] !== undefined) || clean.username !== undefined ||
      (clean.user_auth !== undefined && authStatus(clean.user_auth) === 'authorized');
    const write = (db) => {
      const keys = Object.keys(clean);
      return db.query(`UPDATE users SET ${keys.map(k => `\`${k}\` = ?`).join(', ')} WHERE user = ?`, [...keys.map(k => clean[k]), id]);
    };
    if (locked || clearsReset) {
      const no = await withTransaction(req.db, async (conn) => {
        if (locked) {
          const rows = await lockUsers(conn);
          const refused = lockedRefusal(rows, id, clean);
          if (refused) return refused;
          const me = rows.find(u => Number(u.user) === id);
          if (clean.username !== undefined && clean.username !== me.username && await usernameTaken(conn, clean.username, id)) {
            return [409, `Username "${clean.username}" already exists`];
          }
        }
        await write(conn);
        if (disabling) await clearCredentials(conn, id);
        else if (clearsReset) await clearResetLink(conn, id);
        return null;
      });
      if (no) return res.status(no[0]).json({ status: 'error', message: no[1] });
    }
    else await write(req.db);
    const keys = Object.keys(clean);

    audit(req, 'user_updated', { target_user_id: id, changed: clean });
    // "Show as staff" turned off: how many open tasks it still holds (a count
    // only). Nothing is moved; the page says so. The edit is already written,
    // so a count that cannot be read is left out, not an error.
    const out = { status: 'success', user: id, updated: keys };
    if (ai && clean.ai_as_staff === 0 && Number(existing.ai_as_staff) === 1) {
      try {
        const [[held]] = await req.db.query(
          "SELECT COUNT(*) AS n FROM tasks WHERE task_to = ? AND task_status IN ('Pending', 'Due Today', 'Overdue')", [id]
        );
        out.open_tasks = Number(held && held.n) || 0;
      } catch (err) {
        console.error(`PATCH /api/admin/users/${id}: open-task count failed:`, err.message);
      }
    }
    res.json(out);
  } catch (err) {
    if (busyAnswer(err, res)) return;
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
    const ai = userKind.isAi(existing);
    // Under THE LOCK (header): the cap and the name for an AI user, and for a
    // person that no active AI user goes by one of their names.
    const no = await withTransaction(req.db, async (conn) => {
      const refused = lockedRefusal(await lockUsers(conn), id, { user_auth: 'authorized' });
      if (refused) return refused;
      const [r] = await conn.query(
        "UPDATE users SET user_auth = 'authorized' WHERE user = ?", [id]
      );
      return r.affectedRows ? null : [404, 'User not found'];
    });
    if (no) return res.status(no[0]).json({ status: 'error', message: no[1] });

    audit(req, 'user_enabled', { target_user_id: id });
    // An AI user gets no password by this or any route: nothing signs in as it.
    res.json({ status: 'success', user: id, message: ai ? 'AI user enabled' : 'User enabled — set a password before they can log in' });
  } catch (err) {
    if (busyAnswer(err, res)) return;
    console.error(`POST /api/admin/users/${id}/enable error:`, err);
    res.status(500).json({ status: 'error', message: 'Failed to enable user' });
  }
});

module.exports = router;
module.exports.parseRoles = parseRoles; // exported for tests
module.exports.roleChangeRefusal = roleChangeRefusal;
module.exports.ROLE_MEMBERS = ROLE_MEMBERS;
