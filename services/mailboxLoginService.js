// services/mailboxLoginService.js
//
/**
 * YisraCase's own login on a mailbox (ref/MAILBOX_SYSTEM_DESIGN.md D3 / S5).
 *
 *   adoptProviderLogin(db, mailboxId, actor)  the whole act behind Admin →
 *       Mailboxes → "own login": make a login at the mail host with a password
 *       nobody sees, prove it works, store it, remove the ones made before.
 *   writeLogin(conn, {...})                   the DB half on its own: a
 *       mailbox's IMAP login + secret and its sender's SMTP login + password,
 *       in the caller's transaction.
 *   changeProviderPassword(db, mailboxId, password, actor)  a person's new
 *       password for the mailbox itself (CHANGING THE MAILBOX'S PASSWORD).
 *   addProviderMailbox(db, {domain, local}, actor)  a mailbox that exists at the
 *       provider and not here becomes a row (ADDING A MAILBOX).
 *
 * Callable from routes/api.mailboxes.js and routes/api.mailProvider.js only
 * (services/mailProvider REACH rule): the login and the adding by a superuser,
 * the password by the mailbox's managers too.
 *
 * THE RULES (YisraCase's own login)
 *   Never set the password of a login that exists. Every press makes a NEW one
 *     (chooseLogin), so the stored one works until the commit and nothing ever
 *     has to be put back.
 *   Remove only logins this code made (isGeneratedLogin) that no row signs in
 *     with. A person can make logins on the same mailbox (a phone, a send-as
 *     address): YisraCase cannot see who uses those, and a removed login's
 *     password cannot be had back.
 *
 * ORDER. provider → verify → ONE transaction → audit row → pause → retire.
 *   Before the commit any failure costs only the login this call made: it is
 *     removed again; when that fails, a warning alert names the leftover.
 *   After it, every other login this code made on the mailbox goes (retire):
 *     the one before, and what failed presses left. The pause lets a send or a
 *     poll that already read the old login finish. Best effort: a leftover is
 *     a warning and a note, never a failed press, and the next press retries.
 *   A commit whose answer was lost is looked up (didItLand). When that cannot
 *     be told either, NOTHING is touched at the provider: both logins stay, an
 *     error alert names them, and the caller is told the outcome is unknown.
 *
 * THE SENDER follows only when it is this mailbox's own (senderPlan); left
 * alone, the result says why in words.
 *
 * WHO SIGNS IN WITH A LOGIN: mailboxes.imap_user of a real box and
 * email_credentials.smtp_user, at any host. An alias row carries a copy of its
 * parent's login (maybe an old one) and never signs in, so it does not count.
 *
 * CHANGING THE MAILBOX'S PASSWORD. Refused when anything here signs in with it
 * (passwordUser): this mailbox, another one, a sender, or an extra login that
 * the provider lets in with the mailbox's password. Otherwise: the provider
 * once, then one sign-in with the new password as the proof. Nothing is written
 * here but the audit row, so there is no transaction and nothing to undo. An
 * outcome that cannot be told is said so, audited as 'unknown' and alerted as a
 * warning (YisraCase's own login is untouched); the change is never sent twice.
 *
 * ADDING A MAILBOX. The same login, made and proven the same way (makeLogin,
 * saveLogin), for a mailbox that has no row yet; the lock is on its ADDRESS.
 * What is known beforehand refuses before anything is made. The row is one
 * INSERT: active, reading OFF (the transaction checks that the poller would not
 * take it), no sender, no grants. SMTP is proven too, so that a sender can be
 * made later without a new login; none is made here, because an ordinary sender
 * is open to every staff login (ref/plans.md, "From the Migadu-native arc").
 * Pressed again after a failure it starts over, and once a press works the logins
 * failed presses left are retired. Every press that gets here is audited, refusals
 * too; what the route or providerAddress turns away is not.
 *
 * SECRETS. A generated password lives in this call's memory and, encrypted, in the two
 * rows; one a person chose lives in its call's memory alone. No log line,
 * alert, audit row, error or result carries either, or its length.
 */
'use strict';

const crypto = require('crypto');
const nodemailer = require('nodemailer');
const mailboxService = require('./mailboxService');
const { driverForMailbox, loginState, DRIVERS } = require('./mailProvider');
const imapTransport = require('./mailbox/imapTransport');
const { missingSmtpField, smtpPassProblem, validateBulkState } = require('./emailCredentialRules');
const { withTransaction } = require('../lib/withTransaction');
const { encrypt } = require('../lib/credentialCrypto');
const { generateToken } = require('../lib/token');
const { auditAdminAction } = require('../lib/auth.superuser');
const dbLock = require('../lib/dbLock');
const { problem: passwordProblem } = require('../public/js/mailboxPassword'); // the dialog's rule too

const { httpError } = mailboxService;

const PASSWORD_LEN = 40;
const LOGIN_MAX = 255;             // mailboxes.imap_user / email_credentials.smtp_user
const RETRY_PAUSE_MS = 3_000;      // a new login may take a moment to reach the mail servers
const VERIFY_TIMEOUT_MS = 30_000;
const RETIRE_DELAY_MS = 15_000;    // between saving the new login and removing the old
const NAME_TRIES = 6;              // yc-<mailbox>, then five with a random tail

const NOT_CHANGED = 'The mailbox settings were not changed.';
const PASSWORD_KEPT = 'The password was not changed.';

const sentences = (...parts) => parts.filter(Boolean).join(' ');
const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
const codeOf = (err) => (err && err.code) || (err && err.status) || 'error';

function sendAlert(db, o) {
  try {
    const { alert } = require('../lib/alerting'); // deferred — circular-dep convention
    return Promise.resolve(alert(db, { source: 'app', ...o })).catch(() => {});
  } catch (_) {
    return Promise.resolve();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rows
// ─────────────────────────────────────────────────────────────────────────────

const MAILBOX_SQL = `SELECT id, address, display_name, imap_host, imap_port, imap_user, imap_secret,
         send_credential_id, alias_of
    FROM mailboxes WHERE id = ? LIMIT 1`;
const SENDER_SQL = `SELECT id, email, provider, smtp_host, smtp_port, smtp_user, smtp_pass,
         bulk_ok, events_driver, driver_config
    FROM email_credentials WHERE id = ? LIMIT 1`;

/** Never returned to a caller outside this file: both rows carry a ciphertext. */
async function loadMailbox(db, id, { lock = false } = {}) {
  const [[row]] = await db.query(MAILBOX_SQL + (lock ? ' FOR UPDATE' : ''), [id]);
  return row || null;
}

async function loadSender(db, id, { lock = false } = {}) {
  if (id == null) return null;
  const [[row]] = await db.query(SENDER_SQL + (lock ? ' FOR UPDATE' : ''), [id]);
  return row || null;
}

/** The box must be a real one at a host a driver serves. → the driver. */
function assertAdoptable(box) {
  if (!box) throw httpError(404, 'Mailbox not found');
  if (box.alias_of != null) {
    throw httpError(400, 'A send-as address has no login of its own — it uses the login of the mailbox it belongs to');
  }
  const driver = driverForMailbox(box);
  if (!driver) throw httpError(400, 'YisraCase cannot make its own login at this mailbox\'s mail host');
  return driver;
}

/**
 * Does this mailbox's sender move to the new login too?
 * → {sender: row|null, reason: string|null}. sender null = left alone, and
 * `reason` says why. With a sender, a reason is a note: the send-as addresses
 * of this mailbox that send through the same row.
 */
async function senderPlan(db, box, driver) {
  const left = (why) => ({ sender: null, reason: why });
  if (box.send_credential_id == null) return left('This mailbox has no sender, so there was nothing to change for sending.');
  const s = await loadSender(db, box.send_credential_id);
  if (!s) return left('The sender this mailbox points to no longer exists.');
  if (s.provider !== 'smtp') return left(`Its sender (#${s.id}) does not sign in with a password.`);
  if (Number(s.bulk_ok || 0) !== 0) return left(`Its sender (#${s.id}) is a marketing sender.`);
  if (lower(s.email) !== lower(box.address)) return left(`Its sender (#${s.id}) sends as ${s.email}, not as this mailbox.`);
  if (lower(s.smtp_host) !== driver.smtp.host) return left(`Its sender (#${s.id}) sends through ${s.smtp_host}, not through ${driver.label}.`);
  const [users] = await db.query(
    'SELECT id, address, alias_of FROM mailboxes WHERE send_credential_id = ? AND id <> ? ORDER BY id', [s.id, box.id]
  );
  const other = users.find((u) => Number(u.alias_of) !== Number(box.id));
  if (other) return left(`Its sender (#${s.id}) is also used by mailbox #${other.id} (${other.address}).`);
  return {
    sender: s,
    reason: users.length
      ? `${users.map((u) => u.address).join(', ')} ${users.length === 1 ? 'sends' : 'send'} through the same sender, `
        + 'so that mail now uses the new login too. Send a test message from there.'
      : null,
  };
}

/** The row that signs in with `login`, {row, address}, or null (header: WHO SIGNS IN). */
async function rowSigningIn(db, login) {
  const [[box]] = await db.query(
    'SELECT id, address FROM mailboxes WHERE imap_user = ? AND alias_of IS NULL LIMIT 1', [login]
  );
  if (box) return { row: `mailbox #${box.id}`, address: box.address };
  const [[cred]] = await db.query('SELECT id, email FROM email_credentials WHERE smtp_user = ? LIMIT 1', [login]);
  return cred ? { row: `sender #${cred.id}`, address: cred.email } : null;
}

/** The same in words, 'sender #3 (a@b)': for a superuser, or as a yes / no. */
async function signedInBy(db, login) {
  const r = await rowSigningIn(db, login);
  return r && `${r.row} (${r.address})`;
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const pick = (chars) => chars[crypto.randomInt(chars.length)];
/** 'a1b2': letter, digit, letter, digit — never a word a person would add (yc-fred-send). */
const randomTail = () => [LETTERS, '0123456789', LETTERS, '0123456789'].map(pick).join('');

/** Is `loginLocal` a name this code gives a login of the mailbox `local`? The one test for "ours to remove". */
function isGeneratedLogin(driver, local, loginLocal) {
  if (loginLocal === driver.loginLocalFor(local)) return true;
  const m = /-([a-z][0-9][a-z][0-9])$/.exec(loginLocal);
  return !!m && loginLocal === driver.loginLocalFor(local, m[1]);
}

/**
 * The name for the new login: yc-<mailbox>, or yc-<mailbox>-<tail> when that is
 * at the provider already or a row signs in with it. `plain: false` = skip the first.
 */
async function chooseLogin(db, { driver, local, domain, held, address, kept, plain = true }) {
  for (let i = plain ? 0 : 1; i < NAME_TRIES; i++) {
    const loginLocal = driver.loginLocalFor(local, i === 0 ? null : randomTail());
    const login = `${loginLocal}@${domain}`;
    if (login.length > LOGIN_MAX) throw httpError(400, `${address} is not an address YisraCase can make a login for.`);
    if (held.logins.some((l) => l.address === login)) continue;
    if (await signedInBy(db, login)) continue;
    return { loginLocal, login };
  }
  throw httpError(409, sentences(`YisraCase found no free name for a new login on ${address}.`, kept));
}

// ─────────────────────────────────────────────────────────────────────────────
// Verify
// ─────────────────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('no answer in time'), { code: 'ETIMEDOUT' })), ms);
  });
  promise.catch(() => {});         // it may still fail after the timeout won
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Run a check, once more after a short pause when it failed. Never a third time. */
async function twice(check, { pauseMs, timeoutMs }) {
  try {
    return await withTimeout(check(), timeoutMs);
  } catch (_) {
    await sleep(pauseMs);
    return withTimeout(check(), timeoutMs);
  }
}

async function smtpSignIn(driver, login, password, timeoutMs) {
  const transporter = nodemailer.createTransport({
    ...driver.smtp,
    auth: { user: login, pass: password },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    disableFileAccess: true,
  });
  try {
    await transporter.verify();
  } finally {
    transporter.close();
  }
}

/** The new login reads the box, and signs in to send when `smtp`. Else 502. */
async function verifyLogin({ box, driver, login, password, smtp, kept, pauseMs, timeoutMs }) {
  const step = async (what, check) => {
    try {
      await twice(check, { pauseMs, timeoutMs });
    } catch (err) {
      const why = imapTransport.scrub(err && err.message, password, login).slice(0, 200);
      console.warn(`[mailboxLogin] mailbox ${box.id ?? box.address}: new login failed the ${what} check: ${codeOf(err)} ${why}`);
      throw httpError(502, sentences(`The new login could not ${what} at ${driver.label}.`, kept));
    }
  };
  const row = {
    id: box.id, address: box.address, imap_host: box.imap_host, imap_port: box.imap_port,
    imap_user: login, imap_secret: encrypt(password),
  };
  await step('read mail', () => imapTransport.listFolders(row));
  if (smtp) await step('sign in to send', () => smtpSignIn(driver, login, password, timeoutMs));
}

// ─────────────────────────────────────────────────────────────────────────────
// The DB write
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Set a mailbox's IMAP login + secret and, with `senderId`, that sender's SMTP
 * login + password — together, in the CALLER's transaction. The mailbox half
 * is mailboxService.updateMailbox (its own rules: one poller per login …); the
 * sender half holds to the sender editor's rules (services/emailCredentialRules).
 * The caller decides that the sender is this mailbox's to change (senderPlan).
 */
async function writeLogin(conn, { mailboxId, login, password, senderId = null }) {
  if (typeof login !== 'string' || !login || login.length > LOGIN_MAX) throw httpError(400, 'the login name does not fit');
  if (typeof password !== 'string' || !password) throw httpError(400, 'a password is required');

  const { mailbox } = await mailboxService.updateMailbox(
    conn, mailboxId, { imap_user: login, imap_secret: password }, { su: true }
  );
  if (senderId == null) return { mailbox };

  const s = await loadSender(conn, senderId, { lock: true });
  if (!s) throw httpError(409, `Sender #${senderId} no longer exists`);
  const next = { ...s, smtp_user: login, smtp_pass: encrypt(password) };
  const tooLong = smtpPassProblem(password);
  if (tooLong) throw httpError(400, tooLong);
  const missing = missingSmtpField(next);
  if (missing) throw httpError(400, `${missing} is required when provider=smtp`);
  const problem = await validateBulkState(conn, next, {
    bulk_ok: Number(s.bulk_ok || 0) !== 0, events_driver: s.events_driver, driver_config: s.driver_config,
  });
  if (problem) throw httpError(problem.status, problem.message);
  await conn.query('UPDATE email_credentials SET smtp_user = ?, smtp_pass = ? WHERE id = ?',
    [next.smtp_user, next.smtp_pass, senderId]);
  return { mailbox };
}

/**
 * The rows are still the ones the checks were made on, else 409: an edit made
 * meanwhile is never written over. Both rows are locked here, before the first write.
 */
async function assertUnchanged(conn, { box, driver, login, sender }) {
  const changed = () => httpError(409, 'This mailbox or its sender was changed by someone else meanwhile, so the new login was not saved. Reload the page and try again.');
  const now = await loadMailbox(conn, box.id, { lock: true });
  if (!now) throw changed();
  for (const k of ['address', 'imap_host', 'imap_port', 'imap_user', 'imap_secret', 'send_credential_id', 'alias_of']) {
    if (String(now[k] ?? '') !== String(box[k] ?? '')) throw changed();
  }
  if (sender) {
    const s = await loadSender(conn, sender.id, { lock: true });
    if (!s || s.smtp_user !== sender.smtp_user || s.smtp_pass !== sender.smtp_pass) throw changed();
    if (!(await senderPlan(conn, now, driver)).sender) throw changed();
  }
  if (await signedInBy(conn, login)) throw changed();
}

/**
 * The commit's answer was lost: did it land? true | false | null (cannot tell,
 * asked twice). `find` reads the mailbox's row, LOCKING, so a commit still being
 * applied is waited for.
 * The new name was in no row before, so the mailbox showing it means it landed.
 * A row other than the mailbox showing it = landed and edited since: cannot tell.
 */
async function didItLand(db, find, login, pauseMs) {
  for (let i = 0; i < 2; i++) {
    if (i) await sleep(pauseMs);
    try {
      const now = await find();
      if (now && lower(now.imap_user) === login) return true;
      if (!(await signedInBy(db, login))) return false;
    } catch (_) { /* asked once more */ }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// The provider
// ─────────────────────────────────────────────────────────────────────────────

/** A driver's error → what the superuser reads. The provider's own 401 is never OUR 401. */
function providerRefusal(err, driver, address, kept = NOT_CHANGED) {
  if (!err || !err.provider) return err;
  switch (err.code) {
    case 'PROVIDER_CREDENTIAL_MISSING':
      return httpError(409, `No ${driver.label} credential is chosen yet. Pick one in YisraCase Config → System → Integrations → Mail provider credential.`);
    case 'PROVIDER_NOT_AUTHORIZED':
      return httpError(409, `The chosen ${driver.label} credential is missing or not allowed for ${driver.label}'s address. Check it in Connections.`);
    case 'PROVIDER_BAD_ADDRESS':
      return httpError(400, `${address} is not an address YisraCase can make a login for.`);
    case 'PROVIDER_NOT_FOUND':
      return httpError(409, `${driver.label} has no mailbox ${address}.`);
    case 'PROVIDER_UNAUTHORIZED':
      return httpError(502, sentences(`${driver.label} did not accept YisraCase's credential.`, kept, 'Check it in Connections.'));
    case 'PROVIDER_UNREACHABLE':
      return httpError(502, sentences(`${driver.label} did not answer.`, kept));
    case 'PROVIDER_LOGIN_EXISTS':
      return httpError(409, sentences(`${err.message}.`, kept, 'Try again.'));
    default:
      return httpError(502, sentences(`${driver.label} refused to set up the login (${err.message}).`, kept));
  }
}

/** local@domain, or a 400. The driver checks the shape of both parts again. */
function splitAddress(address) {
  const parts = lower(address).split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw httpError(400, `${address} is not an address YisraCase can make a login for.`);
  return { local: parts[0], domain: parts[1] };
}

/** Remove one login, once more after a short pause when it failed. → is it gone? */
async function removeLogin(db, { driver, target, box, pauseMs }) {
  for (let i = 0; i < 2; i++) {
    if (i) await sleep(pauseMs);
    try {
      await driver.removeLogin(db, target);
      return true;
    } catch (err) {
      console.warn(`[mailboxLogin] mailbox ${box.id ?? box.address}: could not remove ${target.loginLocal}@${target.domain} at ${driver.label}: ${codeOf(err)}`);
    }
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// The act
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What becomes of the logins the provider listed before this press.
 * → {ours: [{address, local}], before: [address]}: ours = made by this code, to
 * be removed; before = the logins the rows had, never the mailbox's own address.
 */
function oldLogins({ box, sender, held, driver, local }) {
  const had = new Set([box.imap_user, sender && sender.smtp_user].map(lower));
  const extra = held.logins.filter((l) => l.address !== lower(box.address));
  return {
    ours: extra.filter((l) => isGeneratedLogin(driver, local, l.local)),
    before: extra.filter((l) => had.has(l.address)).map((l) => l.address),
  };
}

/** Remove `ours`, except what a row signs in with. → {removed, kept: [{login, by}], left}. Never throws. */
async function retire(db, { ours, remove }) {
  const out = { removed: [], kept: [], left: [] };
  for (const old of ours) {
    let by;
    try { by = await signedInBy(db, old.address); } catch (_) { out.left.push(old.address); continue; }
    if (by) out.kept.push({ login: old.address, by });
    else if (await remove(old.local)) out.removed.push(old.address);
    else out.left.push(old.address);
  }
  return out;
}

/** Was the NAME refused, nothing made? The provider's 400 is opaque: a name taken elsewhere in the domain reads the same. */
const nameRefused = (err) => !!err && !err.created
  && (err.code === 'PROVIDER_LOGIN_EXISTS' || (err.code === 'PROVIDER_REFUSED' && err.httpStatus === 400));

/**
 * Make a login on a mailbox at the provider and prove that it signs in; when it
 * does not, take it back. What every act here that needs a new login shares:
 * nothing is written here, and saveLogin() goes on from what it returns.
 *   box    the mailbox: its row, or for one that has none yet the same fields, id null
 *   held   {logins} it has at the provider now
 *   smtp   prove that it signs in to send too
 *   words  {kept: what a failure says was left alone,
 *           before: the same for the alert about a login left there, unsaved: for the one
 *           about a login that was not saved, tell: say in the message what is left at the provider}
 * → {login, password, remove, takeBack, say, leftover, ending, …}
 * An error it throws, or that ending() makes, carries `left_login` when the
 * login may still be there.
 */
async function makeLogin(db, { box, driver, local, domain, held, smtp, words, pauseMs, timeoutMs }) {
  const { kept } = words;
  const refusal = (err) => providerRefusal(err, driver, box.address, kept);
  const naming = { driver, local, domain, held, address: box.address, kept };
  let { loginLocal, login } = await chooseLogin(db, naming);

  const password = generateToken(PASSWORD_LEN);
  const remove = (l) => removeLogin(db, { driver, target: { domain, local, loginLocal: l }, box, pauseMs });
  const known = box.id != null;
  const say = (severity, title, message, context = {}) => sendAlert(db, {
    kind: 'mailbox_login', group_key: `app:mailbox_login:${known ? box.id : box.address}`.slice(0, 200), severity, title,
    message: `Mailbox ${known ? `${box.id} (${box.address})` : box.address}: ${message}`,
    context: { ...(known ? { mailbox_id: box.id } : { address: box.address }), login, ...context },
    ...(known ? { ref_table: 'mailboxes', ref_id: box.id } : {}),
  });
  const leftover = () => `The login ${login}, made for this, may still be at ${driver.label}.`;
  /** `err` as the caller reads it, with what is left at the provider. */
  const ending = (err, clean) => {
    if (clean) return err;
    const known4xx = Number.isInteger(err.status);
    return Object.assign(httpError(known4xx ? err.status : 500,
      sentences(known4xx ? err.message : sentences('Something went wrong.', kept), words.tell && leftover())), { left_login: login });
  };
  /**
   * Take back the login this call made. → is nothing left of it? A row that
   * took its name meanwhile keeps it; a database that cannot say does not hold
   * this up — the name was in no row, and no one was told it.
   */
  const takeBack = async () => !(await signedInBy(db, login).catch(() => null)) && await remove(loginLocal);
  /** Give up before the transaction. made = the login is, or may be, there. */
  const giveUp = async (err, made) => {
    const clean = !made || await takeBack();
    if (!clean) {
      await say('warning', 'An unused mailbox login was left at the provider',
        `a new login for YisraCase failed, and could not be removed again. ${leftover()} ${words.before}`);
    }
    return ending(err, clean);
  };
  const create = () => driver.ensureLogin(db, { domain, local, loginLocal, name: box.display_name || box.address, password });
  // Refused outright = not made. Otherwise it may have been.
  const failed = (err) => giveUp(refusal(err), !!(err && (err.ambiguous || err.created)));

  try {
    await create();
  } catch (err) {
    if (!nameRefused(err) || loginLocal !== driver.loginLocalFor(local)) throw await failed(err);
    const first = login;
    ({ loginLocal, login } = await chooseLogin(db, { ...naming, plain: false }));
    try {
      await create();
    } catch (again) {
      if (!nameRefused(again)) throw await failed(again);
      throw httpError(502, sentences(`${driver.label} refused to make the login under either name tried, ${first} and ${login} (${again.message}).`, kept));
    }
  }

  try {
    await verifyLogin({ box, driver, login, password, smtp, kept, pauseMs, timeoutMs });
  } catch (err) {
    throw await giveUp(err, true);
  }
  return { box, driver, login, password, kept, unsaved: words.unsaved, pauseMs, remove, takeBack, say, leftover, ending };
}

/**
 * Save a login makeLogin() made: `write(conn)` in ONE transaction. When it did
 * not land the login is taken back; when that cannot be told, nothing at the
 * provider is touched and `doubt(code)` words it.
 *   find()        the mailbox's row, by a locking read (didItLand)
 *   unsaved       what an unforeseen failure is called
 *   doubt(code)   {alert, context, message}
 * → what write() returned, or null when the commit landed and its answer was lost.
 */
async function saveLogin(db, made, { write, find, unsaved, doubt }) {
  const { box, driver, login, kept } = made;
  let written = false;      // every statement ran: only the commit can still be in doubt
  try {
    return await withTransaction(db, async (conn) => {
      written = false;
      const out = await write(conn);
      written = true;
      return out;
    });
  } catch (err) {
    const landed = written ? await didItLand(db, find, login, made.pauseMs) : false;
    if (landed === null) {
      const d = doubt(codeOf(err));
      await made.say('error', 'A mailbox login may or may not have been saved', d.alert, { ...d.context, code: codeOf(err) });
      throw Object.assign(httpError(500, d.message), { unknown: true, left_login: login });
    }
    if (!landed) {
      // Never the driver's own error: mysql2 puts the statement on it.
      console.warn(`[mailboxLogin] mailbox ${box.id ?? box.address}: the new login was not saved: ${codeOf(err)}`);
      const clean = await made.takeBack();
      await made.say('warning', 'A new mailbox login was not saved',
        sentences(`${driver.label} accepted ${login}, but YisraCase did not save it (${codeOf(err)}). ${made.unsaved}`, !clean && made.leftover()),
        { code: codeOf(err) });
      throw made.ending(Number.isInteger(err && err.status) ? err : httpError(500, sentences(unsaved, kept)), clean);
    }
    return null;
  }
}

async function adopt(db, mailboxId, actor, { pauseMs, timeoutMs, retireDelayMs }) {
  const box = await loadMailbox(db, mailboxId);
  const driver = assertAdoptable(box);
  const { local, domain } = splitAddress(box.address);

  const held = await driver.getMailbox(db, { domain, local }).catch((err) => { throw providerRefusal(err, driver, box.address); });
  const { sender, reason } = await senderPlan(db, box, driver);
  const made = await makeLogin(db, {
    box, driver, local, domain, held, smtp: !!sender, pauseMs, timeoutMs,
    words: { kept: NOT_CHANGED, before: 'The mailbox signs in as before.', unsaved: 'It still signs in as before.', tell: true },
  });
  const { login, password, remove, say } = made;

  const saved = await saveLogin(db, made, {
    write: async (conn) => {
      await assertUnchanged(conn, { box, driver, login, sender });
      return writeLogin(conn, { mailboxId: box.id, login, password, senderId: sender && sender.id });
    },
    find: () => loadMailbox(db, box.id, { lock: true }),
    unsaved: 'The new login could not be saved.',
    doubt: (code) => ({
      alert: `YisraCase could not confirm whether its new login was saved (${code}). It signs in either as ${login} (new) or as ${box.imap_user} (before). `
        + `Both were left at ${driver.label}. Open the mailbox in Admin → Mailboxes to see which one it shows; the other may be unused.`,
      context: { previous: box.imap_user },
      message: 'YisraCase could not confirm whether the new login was saved. Reload the page and open this mailbox again '
        + `to see which login it shows: ${login} is the new one, ${box.imap_user} the one before.`,
    }),
  });
  let mailbox = saved && saved.mailbox;

  // Saved. From here on nothing may turn it into a failure. The audit row is
  // first: a process that ends in the pause below must leave it behind.
  const { ours, before } = oldLogins({ box, sender, held, driver, local });
  const foreign = before.filter((a) => !ours.some((o) => o.address === a));
  await auditAdminAction(db, {
    tool: 'mailboxes', ...actor, status: 'success',
    details: {
      action: 'mailbox_provider_login',
      mailbox_id: box.id,
      address: box.address,
      imap_user: { from: box.imap_user, to: login },
      sender_id: box.send_credential_id ?? null,
      smtp_user: sender ? { from: sender.smtp_user, to: login } : null,
      old_logins: { remove_if_unused: ours.map((l) => l.address), left: foreign },
    },
  }).catch((err) => console.error('[mailboxLogin] audit log failed:', codeOf(err)));

  if (!mailbox) {
    mailbox = await mailboxService.getMailbox(db, box.id, { su: true }).catch(() => ({
      id: box.id, address: box.address, imap_user: login, has_secret: true, provider_login: loginState({ ...box, imap_user: login }), provider_password: true,
    }));
  }

  if (ours.length) await sleep(retireDelayMs);
  const old = await retire(db, { ours, remove });
  if (old.removed.length) console.log(`[mailboxLogin] mailbox ${box.id}: removed at ${driver.label}: ${old.removed.join(', ')}`);
  const names = old.left.join(', ');
  if (names) {
    await say('warning', 'An old mailbox login was left at the provider',
      `YisraCase now signs in as ${login}, but could not remove what it made earlier at ${driver.label}: ${names}. The next renewal tries again.`,
      { leftover: old.left });
  }
  const notes = old.kept.filter((k) => before.includes(k.login));
  for (const address of foreign) {
    const by = await signedInBy(db, address).catch(() => null);
    notes.push({ login: address, by });
  }
  const note = [
    ...notes.map((n) => (n.by ? `The login used before, ${n.login}, was kept: ${n.by} still signs in with it.`
      : `The login used before, ${n.login}, was not made by YisraCase and was left at ${driver.label}; remove it there if nothing else uses it.`)),
    ...(names ? [`YisraCase could not remove what it made earlier at ${driver.label}: ${names}. The next renewal tries again.`] : []),
  ].join(' ');

  return {
    mailbox,
    login: { imap_user: login, sender: sender ? 'repointed' : 'unchanged', ...(reason ? { reason } : {}), ...(note ? { note } : {}) },
  };
}

/**
 * Give YisraCase its own login on a mailbox, or a fresh one in place of the one it has.
 * `actor` = the audit row's who/where: {userId, username, route, method, ip, userAgent}.
 * → {mailbox (SU projection), login: {imap_user, sender: 'repointed'|'unchanged', reason?, note?}}
 *   (reason = about the sender; note = about earlier logins that are still there)
 * Throws httpError; every message is fit for the superuser.
 *
 * One at a time per mailbox: a second press would remove, as a leftover, the
 * login the first has made and not saved yet.
 */
async function adoptProviderLogin(db, mailboxId, actor, {
  pauseMs = RETRY_PAUSE_MS, timeoutMs = VERIFY_TIMEOUT_MS, retireDelayMs = RETIRE_DELAY_MS,
} = {}) {
  return oneAtATime(db, mailboxId, {
    busy: 'This mailbox\'s login is being changed right now. Try again in a minute.', kept: NOT_CHANGED,
  }, (id) => adopt(db, id, actor, { pauseMs, timeoutMs, retireDelayMs }));
}

/**
 * Run `act(id)` alone on this mailbox: a login and a password change share the
 * lock, so neither checks rows or logins the other is changing. `busy` = the 409
 * when it is held; `kept` = what an unforeseen error says was left alone.
 */
async function oneAtATime(db, mailboxId, words, act) {
  // An array would reach SQL as a list (CLAUDE.md, "A request value is TEXT").
  if (!['string', 'number'].includes(typeof mailboxId) || !/^[1-9]\d{0,9}$/.test(String(mailboxId))) {
    throw httpError(400, 'mailbox id must be a positive integer');
  }
  const id = Number(mailboxId);
  return locked(db, `mailbox-login:${id}`, `mailbox ${id}`, words, () => act(id));
}

/** Run `act()` holding the lock `name`, on a connection of its own; 409 `busy` when someone has it. `who` = the log's word. */
async function locked(db, name, who, { busy, kept }, act) {
  const conn = await db.getConnection();
  let lock = null;
  let discard = false;
  try {
    lock = await dbLock.acquire(conn, name, 0);
    if (!lock.granted) throw httpError(409, busy);
    return await act();
  } catch (err) {
    if (err && err.dbLockMayBeHeld) discard = true;
    if (err && Number.isInteger(err.status)) throw err;
    // Only an error from before anything changed gets here (every act words the later ones).
    console.error(`[mailboxLogin] ${who}: ${codeOf(err)}`);
    throw httpError(500, sentences('Something went wrong.', kept));
  } finally {
    if (lock && lock.held.length) {
      try { await dbLock.release(conn, lock); } catch (err) {
        discard = true;
        console.warn(`[mailboxLogin] ${who}: lock release failed, dropping the connection: ${codeOf(err)}`);
      }
    }
    if (discard) conn.destroy(); else conn.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// A mailbox of the provider's that is not here yet
// ─────────────────────────────────────────────────────────────────────────────

const DOMAIN_MAX = 128;            // mailboxes.domain
const NAME_MAX = 128;              // mailboxes.display_name

/**
 * {address, local, domain} of a request's two texts, trimmed and lower-cased, or
 * a 400. No query and no provider call: the route asks before anything else.
 */
function providerAddress({ domain, local } = {}) {
  const driver = DRIVERS[0];       // one credential setting, so one provider
  if (!driver) throw httpError(404, 'No mail provider is set up.');
  const at = typeof domain === 'string' && typeof local === 'string' ? { domain: lower(domain), local: lower(local) } : null;
  if (!at || at.domain.length > DOMAIN_MAX || !driver.canHold(at)) throw httpError(400, 'That is not a mailbox address YisraCase can add.');
  return { ...at, address: `${at.local}@${at.domain}` };
}

/** The provider's name for the mailbox as mailboxes.display_name takes it: cut here, between characters, since the server would cut silently. '' → null: the address is shown. */
function displayName(name) {
  let out = '';
  for (const ch of String(name == null ? '' : name).replace(/\s+/g, ' ').trim()) {
    if (out.length + ch.length > NAME_MAX) break;
    out += ch;
  }
  return out.trim() || null;
}

/** 409 when any row has the address: a mailbox or a send-as address, switched off or not. */
async function assertNotHere(db, address) {
  const [[row]] = await db.query('SELECT id, alias_of, active FROM mailboxes WHERE address = ? LIMIT 1', [address]);
  if (!row) return;
  throw httpError(409, `${address} is already in YisraCase, as ${row.alias_of == null ? 'mailbox' : 'send-as address'} #${row.id}${Number(row.active) ? '' : ' (switched off)'}.`);
}

/** The mailbox as the provider lists it now, fit to be added; else an error that says what is in the way. */
async function addable(db, driver, { address, domain }) {
  const unread = () => httpError(502, `What ${driver.label} says about ${address} could not be read. Try again.`);
  const all = await driver.listMailboxes(db, { domain }).catch((err) => {
    // Only a list was asked for: providerRefusal's words for these two are about making a login.
    if (err && err.code === 'PROVIDER_NOT_FOUND') throw httpError(409, `${driver.label} does not list the domain ${domain} any more.`);
    if (err && ['PROVIDER_REFUSED', 'PROVIDER_FAILED'].includes(err.code)) throw unread();
    throw providerRefusal(err, driver, address, '');
  });
  const box = all.find((m) => m.address === address);
  // An entry without an address may be this one: "not there" would be a guess.
  if (!box && all.every((m) => m.address)) throw httpError(409, `${driver.label} does not list a mailbox ${address} any more.`);
  if (!box || !box.whole) throw unread();
  const wrong = [[box.active, 'it is not active'], [box.mayReadImap, 'it may not be read over IMAP'], [box.maySend, 'it may not send']]
    .filter(([fine]) => !fine).map(([, words]) => words);
  if (wrong.length) throw httpError(409, `${address} cannot be added as it is set up at ${driver.label}: ${wrong.join(', ')}. Change that at ${driver.label}, then try again.`);
  return box;
}

/** The row: reading off, no sender. In the caller's transaction, which ends with the poller's own question about it. */
async function insertMailbox(conn, { box, login, password }) {
  await assertNotHere(conn, box.address);
  if (await signedInBy(conn, login)) throw httpError(409, `Something else in YisraCase took the login ${login} meanwhile. Try again.`);
  const { id } = await mailboxService.createMailbox(conn, {
    address: box.address, display_name: box.display_name, imap_host: box.imap_host, imap_port: box.imap_port,
    imap_user: login, imap_secret: password, send_credential_id: null, ingest_enabled: false, active: true,
  });
  const [polled] = await conn.query('SELECT id FROM mailboxes WHERE id = ? AND active = 1 AND ingest_enabled = 1', [id]);
  if (polled.length) throw new Error('the new mailbox would be read');
  return { id };
}

const auditAdd = (db, actor, status, address, details, errorMessage) => auditAdminAction(db, {
  tool: 'mailboxes', ...actor, status, errorMessage, details: { action: 'mailbox_provider_add', address, outcome: status, ...details },
}).catch((err) => console.error('[mailboxLogin] audit log failed:', codeOf(err)));

async function add(db, { address, local, domain }, actor, { pauseMs, timeoutMs }) {
  const driver = DRIVERS[0];
  await assertNotHere(db, address);
  const there = await addable(db, driver, { address, domain });
  const box = {
    id: null, address, display_name: displayName(there.name), imap_host: driver.imapHosts[0], imap_port: driver.imapPort,
  };
  const made = await makeLogin(db, {
    box, driver, local, domain, held: there, smtp: true, pauseMs, timeoutMs,
    words: { kept: '', before: 'The mailbox was not added to YisraCase.', unsaved: 'The mailbox was not added to YisraCase.', tell: false },
  });
  const { login } = made;
  const find = async () => {
    const [[row]] = await db.query('SELECT id, imap_user FROM mailboxes WHERE address = ? LIMIT 1 FOR UPDATE', [address]);
    return row || null;
  };
  const saved = await saveLogin(db, made, {
    write: (conn) => insertMailbox(conn, made),
    find,
    unsaved: 'The mailbox could not be saved in YisraCase.',
    doubt: (code) => ({
      alert: `YisraCase could not confirm whether it was added (${code}). If it is in Admin → Mailboxes, it was, and signs in as ${login}. `
        + `If it is not, that login at ${driver.label} is unused: YisraCase tries to remove it when the mailbox is added.`,
      context: {},
      message: `YisraCase could not confirm whether ${address} was added. Reload the page: if it is in the list of mailboxes, it was added; if not, press the button again.`,
    }),
  });

  // Saved. From here on nothing may turn it into a failure; the audit row first.
  const row = saved || await find().catch(() => null);
  const id = row ? Number(row.id) : null;
  await auditAdd(db, actor, 'success', address, { mailbox_id: id, imap_user: login });

  // What failed presses left. No row signed in with them, so nothing is under way on one: no pause.
  const ours = there.logins.filter((l) => l.address !== address && isGeneratedLogin(driver, local, l.local));
  const { left } = await retire(db, { ours, remove: made.remove });
  if (left.length) {
    await made.say('warning', 'An old mailbox login was left at the provider',
      `it was added and signs in as ${login}, but YisraCase could not remove what it made earlier at ${driver.label}: ${left.join(', ')}. "Renew the login" on the mailbox tries again.`,
      { mailbox_id: id, leftover: left });
  }
  // A marketing sender is not one staff can send through. undefined = could not be asked.
  const sender = await db.query('SELECT id FROM email_credentials WHERE email = ? AND bulk_ok = 0 LIMIT 1', [address]).then(([[r]]) => r || null, () => undefined);

  const label = box.display_name || address;
  return {
    mailbox: { id, address, label },
    did: [
      `A separate login for YisraCase, ${login}, was made at ${driver.label}. It was tested: it can read the mailbox and sign in to send.`,
      `The mailbox is in YisraCase${id == null ? '' : ` as #${id}`}${label === address ? '' : `, named ${label}`}. Reading is switched off, so no mail is read.`,
      sender === null ? 'It cannot send from YisraCase yet: no sender is set up for it.'
        : `The mailbox is not linked to a sender, so it cannot send from Comms${sender ? `; Connections → Email Senders already has a sender for this address (#${sender.id}), which was left as it is, and staff can already send from the address through it` : ''}.`,
      ...(left.length ? [`YisraCase could not remove what it made earlier at ${driver.label}: ${left.join(', ')}. Nothing uses it.`] : []),
    ],
  };
}

/**
 * Bring a mailbox that exists at the provider into YisraCase, with a login of
 * YisraCase's own and reading switched off (header, ADDING A MAILBOX). `actor`
 * as in adoptProviderLogin. → {mailbox: {id, address, label}, did: [sentence…]}
 * Throws httpError with `done` / `not_done` ([sentence…]); every text is fit for
 * the superuser. Pressing again is always safe.
 */
async function addProviderMailbox(db, at, actor, { pauseMs = RETRY_PAUSE_MS, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  const where = providerAddress(at);
  const { address } = where;
  try {
    return await locked(db, `mailbox-add:${address}`, `mailbox ${address}`, {
      busy: `${address} is being added right now. Wait a minute, then reload the page.`, kept: '',
    }, () => add(db, where, actor, { pauseMs, timeoutMs }));
  } catch (err) {
    const e = Number.isInteger(err && err.status) ? err : httpError(500, 'Something went wrong.');
    const { label } = DRIVERS[0];
    const outcome = e.unknown ? 'unknown' : (e.status < 500 ? 'refused' : 'failed');
    e.done = !e.left_login ? [] : [e.unknown ? `A login for YisraCase, ${e.left_login}, was made at ${label} and left there.`
      : `A login made for YisraCase, ${e.left_login}, may still be at ${label}. Nothing uses it. YisraCase tries to remove it when the mailbox is added, and raises an alert if it cannot.`];
    e.not_done = e.unknown ? [] : [`${address} was not added to YisraCase by this press.`];
    await auditAdd(db, actor, outcome, address, { mailbox_id: null, ...(e.left_login ? { left_login: e.left_login } : {}) }, e.message);
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The mailbox's own password
// ─────────────────────────────────────────────────────────────────────────────

/** A row at this provider that signs in as `address` itself, {row, address}, or null. */
async function rowUsingPassword(db, driver, address) {
  const [[box]] = await db.query(
    'SELECT id, address FROM mailboxes WHERE alias_of IS NULL AND imap_host IN (?) AND imap_user = ? ORDER BY id LIMIT 1',
    [driver.imapHosts, address]
  );
  if (box) return { row: `mailbox #${box.id}`, address: box.address };
  const [[cred]] = await db.query(
    'SELECT id, email FROM email_credentials WHERE smtp_host = ? AND smtp_user = ? ORDER BY id LIMIT 1',
    [driver.smtp.host, address]
  );
  return cred ? { row: `sender #${cred.id}`, address: cred.email } : null;
}

/**
 * What of YisraCase signs in with this mailbox's password and would stop with a
 * change, {row, address, login?}, or null. Our rows first: when they refuse, the
 * provider is not asked.
 */
async function passwordUser(db, { box, driver, domain, local }) {
  if (!loginState(box).own_login) return { row: `mailbox #${box.id}`, address: box.address };
  const row = await rowUsingPassword(db, driver, `${local}@${domain}`);
  if (row) return row;
  for (const l of await driver.listLogins(db, { domain, local })) {
    const by = l.usesMailboxPassword ? await rowSigningIn(db, l.address) : null;
    if (by) return { ...by, login: l.address };
  }
  return null;
}

/** A driver's error before or at the change → what the person reads. Never an ambiguous one. */
function passwordRefusal(err, driver, address) {
  if (!err || !err.provider) return err;
  if (err.code === 'PROVIDER_BAD_ADDRESS') return httpError(409, `YisraCase cannot change the password of ${address}.`);
  if (['PROVIDER_REFUSED', 'PROVIDER_FAILED'].includes(err.code)) {
    return httpError(502, `${driver.label} could not do this now (${err.httpStatus || 'an answer YisraCase could not read'}). ${PASSWORD_KEPT}`);
  }
  return providerRefusal(err, driver, address, PASSWORD_KEPT);
}

async function changePassword(db, mailboxId, password, actor, { su, pauseMs, timeoutMs }) {
  const box = await loadMailbox(db, mailboxId);
  if (!box) throw httpError(404, 'Mailbox not found');
  if (box.alias_of != null) throw httpError(409, 'A send-as address has no password of its own. Change it on the mailbox it belongs to.');
  const driver = driverForMailbox(box);
  if (!driver) throw httpError(409, 'YisraCase cannot change a password at this mailbox\'s mail host. Change it there.');
  const { local, domain } = splitAddress(box.address);

  const user = await passwordUser(db, { box, driver, domain, local })
    .catch((err) => { throw passwordRefusal(err, driver, box.address); });
  if (user) {
    // A manager may not see that row: its kind and number only, no address or login.
    const who = !su ? user.row
      : `${user.row} (${user.address})${user.login ? `, through the extra login ${user.login},` : ''}`;
    throw httpError(409, `${PASSWORD_KEPT} YisraCase signs in with this mailbox's password for ${who} and would stop working there. `
      + 'Give YisraCase its own login first: a superuser does that in Admin → Mailboxes (senders: Connections → Email Senders).');
  }

  let doubt = null;                  // why the outcome cannot be told
  try {
    await driver.setMailboxPassword(db, { domain, local, password });
  } catch (err) {
    if (err && err.code === 'PROVIDER_REFUSED' && err.httpStatus === 400) {
      throw httpError(400, `The mail host refused that password. ${PASSWORD_KEPT} Try a longer or less common one.`);
    }
    if (!err || !err.ambiguous) throw passwordRefusal(err, driver, box.address);
    doubt = codeOf(err);
  }
  if (!doubt) {
    try {
      const row = {
        id: box.id, address: box.address, imap_host: box.imap_host, imap_port: box.imap_port,
        imap_user: `${local}@${domain}`, imap_secret: encrypt(password),
      };
      await twice(() => imapTransport.listFolders(row), { pauseMs, timeoutMs });
    } catch (err) {
      doubt = `sign-in: ${codeOf(err)}`;
    }
  }

  await auditAdminAction(db, {
    tool: 'mailboxes', ...actor, status: doubt ? 'unknown' : 'success',
    details: {
      action: 'mailbox_provider_password', mailbox_id: box.id, address: box.address, outcome: doubt ? 'unknown' : 'success',
    },
  }).catch((err) => console.error('[mailboxLogin] audit log failed:', codeOf(err)));

  if (doubt) {
    console.warn(`[mailboxLogin] mailbox ${box.id}: password change, outcome unknown: ${doubt}`);
    await sendAlert(db, {
      kind: 'mailbox_password', group_key: `app:mailbox_password:${box.id}`, severity: 'warning',
      title: 'A mailbox password may or may not have changed',
      message: `Mailbox ${box.id} (${box.address}): someone changed its password from YisraCase, and YisraCase could not confirm it at ${driver.label} (${doubt}). `
        + 'YisraCase reads and sends with its own login and is not affected.',
      context: { mailbox_id: box.id, code: doubt }, ref_table: 'mailboxes', ref_id: box.id,
    });
    throw httpError(502, 'The password may or may not have changed. Try signing in with the new one, then the old one.');
  }
  return { status: 'success', message: `The password of ${box.address} was changed. Mail apps will ask for the new one. YisraCase is not affected.` };
}

/**
 * Set a new password on the mailbox itself, at the mail host. `actor` as in
 * adoptProviderLogin. → {status, message}. Throws httpError; every message is
 * fit for the person who asked: `su` = a superuser, who is told whose address
 * and which login a refusal is about. The password is stored nowhere.
 */
async function changeProviderPassword(db, mailboxId, password, actor, {
  su = false, pauseMs = RETRY_PAUSE_MS, timeoutMs = VERIFY_TIMEOUT_MS,
} = {}) {
  const broken = passwordProblem(password);      // its first test is that it is text
  if (broken) throw httpError(400, broken);
  return oneAtATime(db, mailboxId, { busy: 'Another change to this mailbox is in progress. Try again in a minute.', kept: PASSWORD_KEPT },
    (id) => changePassword(db, id, password, actor, { su, pauseMs, timeoutMs }));
}

module.exports = {
  adoptProviderLogin, changeProviderPassword, addProviderMailbox, providerAddress, writeLogin, isGeneratedLogin, PASSWORD_LEN,
};
