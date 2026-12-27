// tests/mySettings.test.js
//
/**
 * Settings arc, lane W4 — My Settings (public/settings.html) is PERSONAL
 * ONLY, and gains "My access" (read-only) and "Manage access" (grant editor
 * for a non-superuser's can_manage channels).
 *
 * HARNESS. The REAL page runs in jsdom as the top window (window.top ===
 * window, so the page's window.top.apiSend / firmData are this window's).
 * Its apiSend mirrors the shell's (index.html): GET / DELETE without a body,
 * JSON otherwise, a non-2xx throws Error(body.message || body.error). Behind
 * it:
 *   /api/mailboxes*, /api/phone-lines*  the REAL routers (routes/api.mailboxes.js,
 *       routes/api.phoneComms.js), the REAL services/mailboxService.js and
 *       lib/auth.jwtOrApiKey over HTTP on an ephemeral port; the database is
 *       tests/helpers/phoneSPHWorld.js (unknown statements THROW) plus the
 *       three listMailboxesFor statements below, matched by their exact text.
 *       So the URLs, methods and bodies the page sends are judged by the
 *       routes themselves (channel pin, validateGrantBody, manage scope), and
 *       the page reads the shapes the routes really return.
 *   the personal endpoints  a scripted fake shaped like routes/auth.profile.js,
 *       auth.password.js, api.mySignatures.js and api.users.js (untouched by
 *       this lane); anything unscripted is recorded and fails the test.
 *
 * Pinned: no call to the app-settings or contact-role-types APIs, ever, for
 * any persona; the removed firm sections are gone and the pointer is there;
 * profile / password / signature / booking calendars still work; My access
 * (grant rows, a role row, inactive channels, empty, the SU line, a load error
 * verbatim); Manage access visibility (SU no, can_manage grant yes, role-only
 * no, read-only grantee no) and its list / add / toggle / remove on a mailbox
 * and a phone line — exact URLs, methods and bodies — plus the guards (last
 * tick, remove confirm, own-Manage confirm) and server errors verbatim.
 *
 * Mutation-checked (see the W4 worker report).
 *
 * Run:  npx jest tests/mySettings.test.js
 */

'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'my-settings-test-secret';
delete process.env.SU_STEPUP; // step-up ON (the default)

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const { JSDOM, VirtualConsole } = require('jsdom');
const mailboxesRouter = require('../routes/api.mailboxes');
const phoneRouter = require('../routes/api.phoneComms');
const { makeWorld } = require('./helpers/phoneSPHWorld');
const { EG, EVERYONE, effectiveFor, SENDER_COLS, SENDER_JOINS, senderColumns } = require('./helpers/effectiveGrants');

const ROOT = path.join(__dirname, '..');
const PW_JS = fs.readFileSync(path.join(ROOT, 'public/js/mailboxPassword.js'), 'utf8');
const PW_TAG = '<script src="/js/mailboxPassword.js"></script>';
const SETTINGS_HTML = fs.readFileSync(path.join(ROOT, 'public/settings.html'), 'utf8');
const ES_JS = fs.readFileSync(path.join(ROOT, 'public/js/emailSendable.js'), 'utf8');
const ES_TAG = '<script src="/js/emailSendable.js"></script>';
const CA_JS = fs.readFileSync(path.join(ROOT, 'public/js/channelAccess.js'), 'utf8');
const CA_TAG = '<script src="/js/channelAccess.js"></script>';
/** The page with its shared scripts inline: jsdom fetches none. */
const PAGE = SETTINGS_HTML.replace(PW_TAG, () => `<script>${PW_JS}</script>`).replace(ES_TAG, () => `<script>${ES_JS}</script>`).replace(CA_TAG, () => `<script>${CA_JS}</script>`);

const SS = 1; const SB = 5; const SU = 6; const NOBODY = 9; const RENA = 22;

// ── the world: phoneSPHWorld + mailboxes + GET /api/mailboxes ────────────────
const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const PUB = "m.id, m.address, m.domain, m.display_name, m.color, m.active, (SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'mailbox' AND cg.channel_id = m.id AND cg.user <> -1) AS grant_count, (SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'mailbox' AND cg.channel_id = m.id AND cg.user = -1) AS grant_everyone";
const MB_SU = "SELECT m.id, m.address, m.domain, m.display_name, m.color, m.imap_host, m.imap_port, m.imap_user, (m.imap_secret IS NOT NULL AND m.imap_secret <> '') AS has_secret, m.send_credential_id, ec.email AS send_credential_email, m.alias_of, m.alias_label, al.address AS alias_of_address, m.ingest_enabled, m.ingest_folders, m.ingest_state, m.active, m.emit_source_name, m.emit_id_kind, m.created_at, m.updated_at, (SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'mailbox' AND cg.channel_id = m.id AND cg.user <> -1) AS grant_count, (SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'mailbox' AND cg.channel_id = m.id AND cg.user = -1) AS grant_everyone, " + SENDER_COLS + ' FROM mailboxes m ' + SENDER_JOINS + ' LEFT JOIN mailboxes al ON al.id = m.alias_of ORDER BY m.address ASC';
const PLUMBING = `m.imap_host, m.imap_user, m.alias_of, m.send_credential_id, ${SENDER_COLS}`;   // read to compute provider_password and sender, never returned as they are
const MB_ROLE = `SELECT ${PUB}, ${PLUMBING}, g.can_send, g.can_manage, g.own_send FROM mailboxes m ${SENDER_JOINS} LEFT JOIN ${EG} g ON g.channel_id = m.id ORDER BY m.address ASC`;
const MB_GRANTEE = `SELECT ${PUB}, ${PLUMBING}, g.can_read, g.can_send, g.can_manage, g.own_read, g.own_send FROM ${EG} g JOIN mailboxes m ON m.id = g.channel_id ${SENDER_JOINS} WHERE (g.can_read = 1 OR g.can_send = 1 OR g.can_manage = 1) ORDER BY m.address ASC`;

const MAILBOXES = [
  { id: 1, address: 'billing@4lsg.com', domain: '4lsg.com', display_name: 'Billing', color: '#1c7ed6', active: 1 },
  { id: 2, address: 'stuart@4lsg.com', domain: '4lsg.com', display_name: null, color: null, active: 1 },
  { id: 3, address: 'old@mdbl.com', domain: 'mdbl.com', display_name: 'Old box', color: null, active: 0 },
  { id: 4, address: 'shoshana@mdbl.com', domain: 'mdbl.com', display_name: 'Shoshana', color: '#e64980', active: 1 },
];

function world() {
  const W = makeWorld();
  W.T.mailboxes = MAILBOXES.map((b) => ({ ...b }));
  W.failMailboxList = null;
  /** A mailbox grant (W.grant writes phone_line rows; same id sequence). */
  W.mbGrant = (user, mailboxId, flags) => {
    const id = W.grant(user, mailboxId, flags);
    W.T.channel_grants.find((g) => g.id === id).channel_type = 'mailbox';
    return id;
  };
  W.grantRow = (id) => W.T.channel_grants.find((g) => g.id === id) || null;
  const inner = W.db.query;
  const count = (b, all) => W.T.channel_grants.filter((g) => g.channel_type === 'mailbox' && g.channel_id === b.id && (g.user === -1) === all).length;
  const pub = (b) => ({ id: b.id, address: b.address, domain: b.domain, display_name: b.display_name, color: b.color, active: b.active, grant_count: count(b, false), grant_everyone: count(b, true) });
  const plumbing = (b) => ({ imap_host: b.imap_host || 'imap.example', imap_user: b.imap_user || b.address, alias_of: b.alias_of ?? null, ...senderColumns(W.T, b) });
  const byAddr = (a, b) => a.address.localeCompare(b.address);
  W.db = {
    async query(sqlIn, params = []) {
      const sql = norm(sqlIn);
      const p = params || [];
      if (sql === MB_SU || sql === MB_ROLE || sql === MB_GRANTEE) {
        W.statements.push({ sql, params: p });
        if (W.failMailboxList) throw new Error(W.failMailboxList);
        const boxes = [...W.T.mailboxes].sort(byAddr);
        if (sql === MB_SU) {
          return [boxes.map((b) => ({ ...pub(b), imap_host: 'imap.example', imap_port: 993, imap_user: b.address, has_secret: 1,
            send_credential_id: null, send_credential_email: null, alias_of: null, alias_label: null, alias_of_address: null,
            ingest_enabled: 0, ingest_folders: null, ingest_state: null, emit_source_name: null, emit_id_kind: null,
            created_at: null, updated_at: null, ...senderColumns(W.T, b) }))];
        }
        if (sql === MB_ROLE) {
          return [boxes.map((b) => { const g = effectiveFor(W.T, p, b.id); return { ...pub(b), ...plumbing(b), can_send: g.can_send, can_manage: g.can_manage, own_send: g.own_send }; })];
        }
        return [boxes.flatMap((b) => {
          const { channel_id, ...g } = effectiveFor(W.T, p, b.id);
          if (!channel_id || !(Number(g.can_read) || Number(g.can_send) || Number(g.can_manage))) return [];
          return [{ ...pub(b), ...plumbing(b), ...g }];
        })];
      }
      return inner(sqlIn, params);
    },
  };
  return W;
}

// ── the real routers ───────────────────────────────────────────────────────
let W;
const app = express();
app.use(express.json());
app.use((req, res, next) => { req.db = W.db; next(); });
app.use(mailboxesRouter);
app.use(phoneRouter);
let server;
let base;
beforeAll(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

const tok = (user, roles = []) =>
  jwt.sign({ sub: String(user), username: 'u' + user, user_auth: 'authorized', roles, aud: 'staff' }, process.env.JWT_SECRET);

// firm-data's users list (ORDER BY user_name): every user, `active` boolean,
// user_type. Gone is disabled; Kiosk is not staff (user_type 0); Phantom is
// active staff the DB does not know (the server refuses a grant for them).
const FIRM_USERS = [
  { user: 0, user_name: 'Automations', user_type: 1, active: true },
  { user: 6, user_name: 'Fred', user_type: 1, active: true },
  { user: 30, user_name: 'Gone', user_type: 1, active: false },
  { user: 40, user_name: 'Kiosk', user_type: 0, active: true },
  { user: 9, user_name: 'Nobody', user_type: 1, active: true },
  { user: 31, user_name: 'Phantom', user_type: 1, active: true },
  { user: 22, user_name: 'Rena', user_type: 1, active: true },
  { user: 5, user_name: 'Shoshana', user_type: 1, active: true },
  { user: 1, user_name: 'Stuart', user_type: 1, active: true },
];
const ME = {
  [SS]: { user: SS, user_name: 'Stuart', user_fname: 'Stuart', user_lname: 'Sandweiss', username: 'Ssandweiss', email: 'stuart@4lsg.com', roles: 'staff,attorney' },
  [SB]: { user: SB, user_name: 'Shoshana', user_fname: 'Shoshana', user_lname: 'B', username: 'sb', email: 'sb@4lsg.com',
    phone: '2485550100', allow_sms: 1, task_remind_freq: 'Monday,Wednesday', default_email: 'billing@4lsg.com', default_phone: '2489654574', roles: 'staff' },
  [SU]: { user: SU, user_name: 'Fred', user_fname: 'Fred', user_lname: 'IT', username: 'IT', email: 'it@4lsg.com', roles: 'it,admin,su' },
  [NOBODY]: { user: NOBODY, user_name: 'Nobody', user_fname: 'No', user_lname: 'Body', username: 'nobody', email: 'n@4lsg.com', roles: 'staff' },
  [RENA]: { user: RENA, user_name: 'Rena', user_fname: 'Rena', user_lname: 'R', username: 'RENA', email: 'rena@4lsg.com', roles: 'staff' },
};

// ── the page ───────────────────────────────────────────────────────────────
const FORBIDDEN = /\/api\/(app-settings|contact-role-types)/;
const OPEN = [];
afterEach(() => {
  while (OPEN.length) {
    const t = OPEN.pop();
    // personal-only, whatever happened in the test
    expect(t.calls.filter((c) => FORBIDDEN.test(c.endpoint))).toEqual([]);
    expect(t.unscripted).toEqual([]);
    expect(t.errors).toEqual([]);
    t.w.close();
  }
  jest.restoreAllMocks();
});
beforeEach(() => {
  W = world();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

/**
 * Boot the real page as `me`. personal: overrides for the scripted personal
 * endpoints ({ signatures, defaultEmail, meRow, fail: { 'POST /api/auth/…': [status, message] } }).
 */
async function boot(me, { personal = {}, confirmAnswer = true } = {}) {
  const calls = [];
  const unscripted = [];
  const confirms = [];
  const errors = [];
  let inflight = 0;
  const P = {
    signatures: [], defaultEmail: null, sendable: ['billing@4lsg.com'], emailFrom: [{ id: 3, email: 'billing@4lsg.com', from_name: 'Billing' }],
    passwordAnswer: () => { throw new Error('unscripted: provider-password'); },
    meRow: { user: me, user_gcal_id: `cal-${me}@group.calendar.google.com`, freebusy_calendar_ids: JSON.stringify(['a@4lsg.com']) },
    fail: {},
    // routes/auth.recovery.js, as it answers a person with a firm staff address and no recovery address
    recovery: { recovery_email: null, resetTo: ME[me].email, resetVia: 'staff', inside: true, required: me === SU },
    ...personal,
  };
  const err = (status, body) => {
    const e = new Error((body && (body.message || body.error)) || `HTTP ${status}`);
    e.name = 'ApiError'; e.status = status; e.body = body;
    return e;
  };
  async function http(endpoint, method, payload) {
    const r = await fetch(base + endpoint, {
      method,
      headers: { Authorization: `Bearer ${tok(me, me === SU ? ['su'] : [])}`, 'Content-Type': 'application/json' },
      body: payload == null ? undefined : JSON.stringify(payload),
    });
    const text = await r.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!r.ok) throw err(r.status, data);
    return data;
  }
  function personalFake(endpoint, method, payload) {
    const key = `${method} ${endpoint}`;
    if (P.fail[key]) throw err(P.fail[key][0], { error: P.fail[key][1] });
    if (key === 'GET /api/me/signatures') return { status: 'success', signatures: P.signatures, default_email: P.defaultEmail };
    let m;
    if ((m = /^PUT \/api\/me\/signatures\/(\d+)$/.exec(key))) {
      const row = P.signatures.find((s) => s.id === Number(m[1]));
      if (!row) throw err(404, { status: 'error', message: 'Sender not found or not yours' });
      return { status: 'success', signature: { id: row.id, email: row.email, signature_html: payload.signature_html, signature_text: payload.signature_text } };
    }
    if (key === 'GET /api/email-senders/sendable') return { status: 'success', senders: P.sendable.map((email, id) => ({ id, email, from_name: null })) }; // routes/api.sending.js
    if (key === 'GET /api/users/me') return { status: 'success', user: P.meRow };
    if ((m = /^PATCH \/api\/users\/(\d+)\/freebusy-calendars$/.exec(key))) {
      const clean = [...new Set(payload.calendar_ids.map((x) => x.trim()).filter(Boolean))];
      return { status: 'success', user: Number(m[1]), freebusy_calendar_ids: clean };
    }
    if (key === 'POST /api/auth/update-profile') {
      return { status: 'success', message: 'Profile updated successfully',
        user: { ...ME[me], ...payload, user_name: payload.user_fname } };
    }
    if (key === 'POST /api/auth/change-password') return { status: 'success', message: 'Password changed successfully.' };
    if (key === 'GET /api/auth/recovery-email') return { status: 'ok', ...P.recovery };
    if (key === 'POST /api/auth/recovery-email') {
      const a = String(payload.recovery_email || '').trim().toLowerCase();
      // as the route does it: a NEW address waits for its code; removing, or the same address again, is at once
      if (a && a !== P.recovery.recovery_email) {
        P.recovery = { ...P.recovery, pending: { address: a, expires_at: '2030-01-01T00:00:00.000Z' } };
        return { status: 'ok', changed: false, sent: !P.noMail, ...P.recovery };
      }
      const changed = (a || null) !== P.recovery.recovery_email;
      P.recovery = a
        ? { ...P.recovery, pending: null }
        : { ...P.recovery, recovery_email: null, resetTo: ME[me].email, resetVia: 'staff', inside: true, pending: null };
      return { status: 'ok', changed, ...P.recovery };
    }
    if (key === 'POST /api/auth/recovery-email/confirm') {
      const p = P.recovery.pending;
      if (!p) throw err(400, { status: 'error', code: 'no_request', message: 'There is no address waiting to be confirmed.' });
      if (payload.code !== 'ABCD-EFGH-JKMN') throw err(403, { status: 'error', code: 'bad_code', message: 'That is not the code. Check the email and try again.' });
      P.recovery = { ...P.recovery, recovery_email: p.address, resetTo: p.address, resetVia: 'recovery', inside: false, pending: null };
      return { status: 'ok', changed: true, ...P.recovery };
    }
    unscripted.push(key);
    throw err(404, { status: 'error', message: 'unscripted: ' + key });
  }

  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String(e && (e.stack || e.message || e))));
  const dom = new JSDOM(PAGE, {
    runScripts: 'dangerously',
    url: 'https://app.example/settings.html',
    virtualConsole: vc,
    beforeParse(w) {
      w.firmData = {
        currentUser: { ...ME[me] }, users: FIRM_USERS.map((u) => ({ ...u })),
        emailFrom: P.emailFrom,
        phoneLines: [{ id: 2, phone_number: '2489654574', display_name: 'Shoshana' }],
      };
      w.user = w.firmData.currentUser;
      w.confirm = (q) => { confirms.push(String(q)); return typeof confirmAnswer === 'function' ? confirmAnswer(q) : confirmAnswer; };
      w.apiSend = async (endpoint, method = 'GET', payload = null) => {
        method = String(method).toUpperCase();
        calls.push({ endpoint, method, payload: payload == null ? null : JSON.parse(JSON.stringify(payload)) });
        inflight++;
        try {
          if (/\/provider-password$/.test(endpoint)) return await P.passwordAnswer(payload);
          return /^\/api\/(mailboxes|phone-lines)(\/|$)/.test(endpoint)
            ? await http(endpoint, method, payload)
            : personalFake(endpoint, method, payload);
        } finally { inflight--; }
      };
    },
  });
  const w = dom.window;
  const d = w.document;
  const t = { dom, w, d, calls, unscripted, confirms, errors, P };
  OPEN.push(t);
  /** Wait for every request to answer and the page to settle. */
  t.idle = async () => {
    for (let quiet = 0; quiet < 3;) {
      await new Promise((r) => setTimeout(r, 5));
      quiet = inflight === 0 ? quiet + 1 : 0;
    }
  };
  t.$ = (sel) => d.querySelector(sel);
  t.$$ = (sel) => [...d.querySelectorAll(sel)];
  t.text = (sel) => (d.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim();
  t.words = (el) => {
    const out = [];
    const walk = (n) => { if (n.nodeType === 3) { const v = n.nodeValue.replace(/\s+/g, ' ').trim(); if (v) out.push(v); } else n.childNodes.forEach(walk); };
    if (el) walk(el);
    return out.join(' ');
  };
  t.since = (n) => calls.slice(n).map((c) => `${c.method} ${c.endpoint}`);
  t.card = (key) => d.querySelector(`.mg-card[data-mg="${key}"]`);
  t.grantTr = (key, grantId) => t.card(key).querySelector(`tr[data-grant="${grantId}"]`);
  t.flagBox = (key, grantId, flag) => t.grantTr(key, grantId).querySelector(`input[data-acc-flag="${flag}"]`);
  t.tick = (input) => { input.checked = !input.checked; input.dispatchEvent(new w.Event('change', { bubbles: true })); };
  t.type = (el, v) => { el.value = v; el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  t.maRows = (heading) => {
    const label = t.$$('#maBody .yc-flabel').find((x) => x.textContent === heading);
    const box = label && label.nextElementSibling;
    return box && box.querySelector('table')
      ? [...box.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => t.words(td)))
      : null;
  };
  await t.idle();
  return t;
}

// ─────────────────────────────────────────────────────────────────────────────
describe('personal only', () => {
  test('the source names neither settings API and none of the firm editors; the pointer is there', () => {
    expect(SETTINGS_HTML).not.toMatch(FORBIDDEN);
    for (const gone of ['eventTypesSection', 'contactRolesSection', 'dropboxTplSection', 'dynSections', 'addSettingSection',
      'CATEGORY_ORDER', 'VALIDATORS', 'categoryBody', 'settingRow', 'crInit', 'etInit', 'dtInit', 'createSetting',
      'asCreate', 'etSave', 'dtSave', 'crAdd', 'Case Types moved', 'Custom Fields moved']) {
      expect(SETTINGS_HTML).not.toContain(gone);
    }
  });

  test.each([
    ['a superuser', SU], ['an attorney manager', SS], ['a mailbox manager', SB], ['a grantee', RENA], ['someone with nothing', NOBODY],
  ])('%s: the page boots on the personal reads and the two access reads only (+ grants it manages)', async (_label, me) => {
    W.mbGrant(SS, 2, { can_read: true, can_send: true, can_manage: true });
    W.mbGrant(SB, 4, { can_read: true, can_send: true, can_manage: true });
    W.mbGrant(RENA, 1, { can_read: true });
    const t = await boot(me);
    const grants = { [SS]: ['GET /api/mailboxes/2/grants'], [SB]: ['GET /api/mailboxes/4/grants'] }[me] || [];
    expect(t.since(0).sort()).toEqual(['GET /api/me/signatures', 'GET /api/users/me', 'GET /api/auth/recovery-email', 'GET /api/email-senders/sendable', 'GET /api/mailboxes', 'GET /api/phone-lines/readable', ...grants].sort());
    expect(t.$$('.sec-head h2').map((h) => h.textContent.replace('▸', '').trim()))
      .toEqual(['My Account', 'Change Password', 'Password recovery', 'Email Signature', 'My access', 'Manage access']);
    expect(t.$('#content').style.display).toBe('');
    expect(t.$('#loading').style.display).toBe('none');
  });

  test('one pointer to YisraCase Config, Theme and the launcher', async () => {
    const t = await boot(NOBODY);
    const p = t.text('#firmPointer');
    expect(p).toBe('Firm-wide settings live in YisraCase Config (More → YisraCase Config): the Firm tab for admins, the System tab for IT, the vocabulary tabs for everyone. Your colours: More → Theme. Your buttons: All → Customize my launcher.');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('personal sections still work', () => {
  test('My Account: rendered from firmData; Save Profile posts the profile and updates the shell user', async () => {
    const t = await boot(SB);
    expect(t.$('#pFname').value).toBe('Shoshana');
    expect(t.$('#pDefaultEmail').value).toBe('billing@4lsg.com');
    expect(t.$('#pDefaultPhone').value).toBe('2489654574');
    expect(t.$$('#pDays input:checked').map((c) => c.value)).toEqual(['Monday', 'Wednesday']);
    t.$('#pFname').value = 'Shosh';
    t.$('#pPhone').value = '(248) 555-0199';
    const n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([{ method: 'POST', endpoint: '/api/auth/update-profile', payload: {
      user_fname: 'Shosh', user_lname: 'B', username: 'sb', email: 'sb@4lsg.com', phone: '2485550199', allow_sms: 1,
      task_remind_freq: 'Monday,Wednesday', task_email_mode: 'all', default_email: 'billing@4lsg.com', default_phone: '2489654574',
      user_title: null, user_pname: null, user_name_style: 'first',
      followup_digest_on: 0, followup_digest_days: null, followup_digest_time: null,
    } }, { method: 'GET', endpoint: '/api/email-senders/sendable', payload: null }]); // the section is drawn again from the answer
    expect(t.text('#profileStatus')).toBe('Profile updated');
    expect(t.w.firmData.currentUser.user_fname).toBe('Shosh');
  });

  describe('My Account: Default Email (E1b)', () => {
    const FROM = ['billing@4lsg.com', 'office@4lsg.com', 'print@4lsg.com'].map((email, id) => ({ id, email, from_name: '' }));
    const options = (t) => [...t.$('#pDefaultEmail').options].map((o) => [o.value, o.textContent]);
    const saved = async (t) => { const n = t.calls.length; t.$('#profileSave').click(); await t.idle(); return t.calls[n].payload.default_email; };
    test('offers the senders this person may send from, and "none"', async () => {
      const t = await boot(SB, { personal: { emailFrom: FROM, sendable: ['billing@4lsg.com', 'print@4lsg.com'] } });
      expect(options(t)).toEqual([['', '— none —'], ['billing@4lsg.com', 'billing@4lsg.com'], ['print@4lsg.com', 'print@4lsg.com']]);
      expect([t.$('#pDefaultEmail').value, await saved(t)]).toEqual(['billing@4lsg.com', 'billing@4lsg.com']);
    });
    test('a stored default they may not send from — or that is no sender any more — stays, says so, and is saved back unchanged', async () => {
      for (const emailFrom of [FROM, FROM.slice(1)]) {
        const t = await boot(SB, { personal: { emailFrom, sendable: ['print@4lsg.com'] } });
        expect(options(t).sort()).toEqual([['', '— none —'], ['billing@4lsg.com', 'billing@4lsg.com — you can’t send from it'], ['print@4lsg.com', 'print@4lsg.com']]);
        expect([t.$('#pDefaultEmail').value, await saved(t)]).toEqual(['billing@4lsg.com', 'billing@4lsg.com']);
      }
    });
    test('a stored default in other letter case than the sender is that sender: shown once, selected, and marked only when it may not be used', async () => {
      const emailFrom = FROM.map((f) => (f.email === 'billing@4lsg.com' ? { ...f, email: 'Billing@4LSG.com' } : f));
      let t = await boot(SB, { personal: { emailFrom, sendable: ['Billing@4LSG.com', 'print@4lsg.com'] } });
      expect(options(t)).toEqual([['', '— none —'], ['Billing@4LSG.com', 'Billing@4LSG.com'], ['print@4lsg.com', 'print@4lsg.com']]);
      expect(t.$('#pDefaultEmail').value).toBe('Billing@4LSG.com');
      t = await boot(SB, { personal: { emailFrom, sendable: ['print@4lsg.com'] } });
      expect(options(t)).toEqual([['', '— none —'], ['Billing@4LSG.com', 'Billing@4LSG.com — you can’t send from it'], ['print@4lsg.com', 'print@4lsg.com']]);
      expect(t.$('#pDefaultEmail').value).toBe('Billing@4LSG.com');
    });
    test('no default and nothing to send from: "none" stays a choice; the list cannot be read: every sender is offered', async () => {
      let t = await boot(NOBODY, { personal: { emailFrom: FROM, sendable: [] } });
      expect([options(t), t.$('#pDefaultEmail').disabled, t.$('#pDefaultEmail').value]).toEqual([[['', '— none —']], false, '']);
      t = await boot(NOBODY, { personal: { emailFrom: FROM, fail: { 'GET /api/email-senders/sendable': [500, 'down'] } } });
      expect([options(t).length, t.$('#pDefaultEmail').value]).toEqual([4, '']);
    });
  });

  test('My Account: title, preferred name and Greet Me As render the row and post back (lib/staffName)', async () => {
    const t = await boot(SB);
    Object.assign(t.w.firmData.currentUser, { user_title: 'Mrs.', user_pname: 'Shosh', user_name_style: 'preferred' });
    t.w.renderProfile();
    expect([t.$('#pTitle').value, t.$('#pPname').value, t.$('#pNameStyle').value]).toEqual(['Mrs.', 'Shosh', 'preferred']);
    t.$('#pPname').value = '  ';
    t.$('#pNameStyle').value = 'formal';
    const n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.slice(n)[0].payload).toMatchObject({ user_title: 'Mrs.', user_pname: null, user_name_style: 'formal' });
  });

  test('My Account: the greeting follows goes_by, as text; without it, the display name', async () => {
    const t = await boot(SB);
    const hdr = t.w.document.createElement('b');
    hdr.id = 'myNameIs';
    t.w.document.body.appendChild(hdr);
    t.w.syncParentUser({ user_name: 'Shoshana B', goes_by: '<img src=x>' });
    t.w.renderProfile();
    expect(hdr.textContent).toBe('<img src=x>');
    expect(hdr.children).toHaveLength(0);
    expect(t.text('#acctHint')).toBe('Hello, <img src=x>');
    delete t.w.firmData.currentUser.goes_by;
    t.w.renderProfile();
    expect(t.text('#acctHint')).toBe('Hello, Shoshana B');
  });

  test('My Account: the follow-ups digest controls (F3) render the row and post on / days / time; none chosen = null', async () => {
    const t = await boot(SB);
    expect(t.$$('input[name=pFdOn]').find((r) => r.checked).value).toBe('0');           // default off
    expect(t.$$('#pFdDays input:checked')).toEqual([]);
    expect(t.$('#pFdTime').value).toBe('');
    Object.assign(t.w.firmData.currentUser, { followup_digest_on: 1, followup_digest_days: 'Sunday,Thursday', followup_digest_time: '17:30:00' });
    t.w.renderProfile();
    expect(t.$$('input[name=pFdOn]').find((r) => r.checked).value).toBe('1');
    expect(t.$$('#pFdDays input:checked').map((c) => c.value)).toEqual(['Sunday', 'Thursday']);
    expect(t.$('#pFdTime').value).toBe('17:30');
    t.$$('#pFdDays input').find((c) => c.value === 'Monday').checked = true;
    t.$('#pFdTime').value = '18:15';
    let n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.slice(n)[0].payload).toMatchObject({ followup_digest_on: 1, followup_digest_days: 'Sunday,Monday,Thursday', followup_digest_time: '18:15' });
    t.$$('#pFdDays input').forEach((c) => { c.checked = false; });
    t.$('#pFdTime').value = '';
    t.$$('input[name=pFdOn]').find((r) => r.value === '0').checked = true;
    n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.slice(n)[0].payload).toMatchObject({ followup_digest_on: 0, followup_digest_days: null, followup_digest_time: null });
  });

  test('My Account: automated task emails (task_email_mode) render the row, post all / digest, refuse digest with no day', async () => {
    const t = await boot(SB);
    expect(t.$$('input[name=pTaskMode]').find((r) => r.checked).value).toBe('all');      // NULL = every email
    expect(t.text('#pTaskMode + p.note')).toMatch(/only on the Task Reminder Days you tick above/);
    t.w.firmData.currentUser.task_email_mode = 'digest';
    t.w.renderProfile();
    expect(t.$$('input[name=pTaskMode]').find((r) => r.checked).value).toBe('digest');
    let n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.slice(n)[0].payload).toMatchObject({ task_email_mode: 'digest', task_remind_freq: 'Monday,Wednesday' });
    // summary only with no day ticked: refused here, nothing posted
    t.$$('#pDays input').forEach((c) => { c.checked = false; });
    n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([]);
    expect(t.text('#profileStatus')).toBe('Daily summary only needs at least one Task Reminder Day');
    // every email with no day is still fine
    t.$$('input[name=pTaskMode]').find((r) => r.value === 'all').checked = true;
    n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.slice(n)[0].payload).toMatchObject({ task_email_mode: 'all', task_remind_freq: '' });
  });

  test('My Account: a missing field never reaches the server; a server refusal shows its text', async () => {
    const t = await boot(SB, { personal: { fail: { 'POST /api/auth/update-profile': [409, 'That username is already taken'] } } });
    t.$('#pEmail').value = '';
    const n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.length).toBe(n);
    expect(t.text('#profileStatus')).toBe('Please fill all required fields');
    t.$('#pEmail').value = 'sb@4lsg.com';
    t.$('#profileSave').click();
    await t.idle();
    expect(t.text('#profileStatus')).toBe('That username is already taken');
  });

  test('Change Password: posts current + new; a mismatch stays local; the server error shows', async () => {
    const t = await boot(SB, { personal: {} });
    t.$('#pwCurrent').value = 'old1'; t.$('#pwNew').value = 'new12'; t.$('#pwConfirm').value = 'new13';
    let n = t.calls.length;
    t.$('#pwSave').click();
    await t.idle();
    expect(t.calls.length).toBe(n);
    expect(t.text('#pwStatus')).toBe('New passwords do not match');
    t.$('#pwConfirm').value = 'new12';
    n = t.calls.length;
    t.$('#pwSave').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([{ method: 'POST', endpoint: '/api/auth/change-password', payload: { current_password: 'old1', new_password: 'new12' } }]);
    expect(t.text('#pwStatus')).toBe('Password changed');
    expect(t.$('#pwCurrent').value).toBe('');
    t.P.fail['POST /api/auth/change-password'] = [403, 'Current password is incorrect'];
    t.$('#pwCurrent').value = 'x'; t.$('#pwNew').value = 'abcd'; t.$('#pwConfirm').value = 'abcd';
    t.$('#pwSave').click();
    await t.idle();
    expect(t.text('#pwStatus')).toBe('Current password is incorrect');
  });

  // ── A change of staff address takes the current password (routes/auth.profile.js, P1a-3c) ──
  test('My Account: the password box appears only while the Email differs from the saved one, in its own form', async () => {
    const t = await boot(SB, { personal: {} });
    const form = t.$('#peForm');
    expect(form.hidden).toBe(true);
    expect(t.w.getComputedStyle(form).display).toBe('none');
    expect(t.$('#pePassword').closest('form')).toBe(form);
    expect(t.$('#pePassword').autocomplete).toBe('current-password');
    expect(t.$('#peUser').closest('form')).toBe(form);
    expect(t.$('#peUser').hidden).toBe(true);
    expect(t.$('#peUser').value).toBe('sb');
    expect(form.querySelectorAll('button, input[type=submit]').length).toBe(0);
    expect(t.$('#pEmail').closest('form')).toBe(null);
    t.type(t.$('#pEmail'), 'sb@home.example.test');
    expect(form.hidden).toBe(false);
    expect(t.w.getComputedStyle(form).display).not.toBe('none');
    t.type(t.$('#pEmail'), ' SB@4lsg.com ');          // the same address: case and spaces are not a change
    expect(form.hidden).toBe(true);
    // a fill-and-submit does nothing
    const n = t.calls.length;
    const ev = new t.w.Event('submit', { bubbles: true, cancelable: true });
    form.dispatchEvent(ev);
    await t.idle();
    expect(ev.defaultPrevented).toBe(true);
    expect(t.calls.length).toBe(n);
  });

  test('My Account: a new Email is not sent without the password; with it the password rides along once, and never on an ordinary save', async () => {
    const t = await boot(SB, { personal: {} });
    t.$('#pePassword').value = 'stale';               // a value in the hidden box is not sent on an ordinary save
    let n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(Object.keys(t.calls.slice(n)[0].payload)).not.toContain('current_password');
    expect(t.$('#pePassword').value).toBe('');        // renderProfile clears it

    t.$('#pEmail').value = 'sb@home.example.test';    // set without an input event (a password manager, a paste)
    n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls.length).toBe(n);
    expect(t.text('#profileStatus')).toBe('Enter your current password to change your email address');
    expect(t.$('#peForm').hidden).toBe(false);        // …and the box is shown so it can be

    t.$('#pePassword').value = 'my password';
    t.$('#profileSave').click();
    await t.idle();
    expect(t.since(n)).toEqual(['POST /api/auth/update-profile', 'GET /api/email-senders/sendable']); // … and the section is drawn again
    expect(t.calls[n].payload).toMatchObject({ email: 'sb@home.example.test', current_password: 'my password' });
    expect(t.text('#profileStatus')).toBe('Profile updated');
    expect(t.$('#pePassword').value).toBe('');
    expect(t.$('#peForm').hidden).toBe(true);         // the new address is now the saved one

    n = t.calls.length;
    t.$('#profileSave').click();
    await t.idle();
    expect(t.calls[n].payload.email).toBe('sb@home.example.test');
    expect(Object.keys(t.calls[n].payload)).not.toContain('current_password');
  });

  test('My Account: the server\'s refusal of an Email change shows its text and keeps the box open', async () => {
    const t = await boot(SB, { personal: { fail: { 'POST /api/auth/update-profile': [403, 'That is not your current password.'] } } });
    t.type(t.$('#pEmail'), 'sb@home.example.test');
    t.$('#pePassword').value = 'wrong';
    t.$('#profileSave').click();
    await t.idle();
    expect(t.text('#profileStatus')).toBe('That is not your current password.');
    expect(t.$('#peForm').hidden).toBe(false);
    expect(t.$('#pEmail').value).toBe('sb@home.example.test');
  });

  // ── Password recovery (routes/auth.recovery.js) ──
  test('Password recovery: says where a reset goes today, warns when that is firm mail, and tells a superuser they need one', async () => {
    const t = await boot(SB);
    expect(t.calls.filter((c) => c.endpoint === '/api/auth/recovery-email')).toEqual([{ method: 'GET', endpoint: '/api/auth/recovery-email', payload: null }]);
    expect(t.text('#rcNow')).toBe('A forgotten-password link is emailed to your staff address: sb@4lsg.com');
    expect(t.$('#rcWarn').hidden).toBe(false);
    expect(t.text('#rcWarn')).toMatch(/firm mail/);
    expect(t.text('#rcWarn')).not.toMatch(/superuser/);
    expect(t.text('#rcHint')).toBe('not set — recommended');
    expect(t.$('#rcEmail').value).toBe('');
    const su = await boot(SU);
    expect(su.text('#rcWarn')).toMatch(/A superuser needs one before connecting an AI app\.$/);
  });

  test('Password recovery: one already set is shown, with no warning; none on file says so', async () => {
    const t = await boot(SB, { personal: { recovery: { recovery_email: 'sb@home.example.test', resetTo: 'sb@home.example.test', resetVia: 'recovery', inside: false, required: false } } });
    expect(t.text('#rcNow')).toBe('A forgotten-password link is emailed to your recovery address: sb@home.example.test');
    expect(t.$('#rcWarn').hidden).toBe(true);
    expect(t.text('#rcHint')).toBe('set');
    expect(t.$('#rcEmail').value).toBe('sb@home.example.test');
    const none = await boot(SB, { personal: { recovery: { recovery_email: null, resetTo: null, resetVia: 'none', inside: false, required: false } } });
    expect(none.text('#rcNow')).toMatch(/^No address is on file/);
    expect(none.text('#rcHint')).toBe('not set');
  });

  test('Password recovery: saving needs the current password; it posts both, clears the password and repaints; removing works; a server refusal shows', async () => {
    const t = await boot(SB);
    t.$('#rcEmail').value = '  SB@Home.example.test ';
    let n = t.calls.length;
    t.$('#rcSave').click();
    await t.idle();
    expect(t.calls.length).toBe(n);
    expect(t.text('#rcStatus')).toBe('Enter your current password');
    t.$('#rcPassword').value = 'old1';
    t.$('#rcSave').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([{ method: 'POST', endpoint: '/api/auth/recovery-email', payload: { recovery_email: 'SB@Home.example.test', current_password: 'old1' } }]);
    // a NEW address is not in force yet: the page says a code was sent, shows the box for it, and still names the old home
    expect(t.text('#rcStatus')).toBe('Code sent — check that mailbox');
    expect(t.$('#rcPassword').value).toBe('');
    expect(t.text('#rcNow')).toBe('A forgotten-password link is emailed to your staff address: sb@4lsg.com');
    expect(t.$('#rcPending').hidden).toBe(false);
    // jsdom lays nothing out: the wrap rule is pinned on source (the six-width survey shows it drawn)
    expect(SETTINGS_HTML).toMatch(/#rcNow, #rcWarn, #rcPendingNote \{ overflow-wrap: anywhere; \}/);
    expect(t.text('#rcPendingNote')).toBe('Waiting to be confirmed: sb@home.example.test. A code was emailed there. Enter it below within an hour; until then nothing changes.');
    expect(t.text('#rcHint')).toBe('waiting for the code');
    expect(t.$('#rcSave').disabled).toBe(false);
    // the code: empty is not sent; a wrong one shows the server's words and keeps the box; the right one puts the address in force
    n = t.calls.length;
    t.$('#rcConfirm').click();
    await t.idle();
    expect([t.calls.length, t.text('#rcCodeStatus')]).toEqual([n, 'Enter the code from the email']);
    t.$('#rcCode').value = 'WRNG-WRNG-WRNG';
    t.$('#rcConfirm').click();
    await t.idle();
    expect(t.text('#rcCodeStatus')).toBe('That is not the code. Check the email and try again.');
    expect([t.$('#rcPending').hidden, t.$('#rcConfirm').disabled]).toEqual([false, false]);
    // a request the server no longer holds (expired, tried out, an old sign-in): the box goes, the reason shows by Save
    const held = t.P.recovery;
    t.P.recovery = { ...held, pending: null };
    t.$('#rcCode').value = 'ABCD-EFGH-JKMN';
    t.$('#rcConfirm').click();
    await t.idle();
    expect([t.$('#rcPending').hidden, t.text('#rcStatus'), t.text('#rcHint')]).toEqual([true, 'There is no address waiting to be confirmed.', 'not set — recommended']);
    // the server says when no code could be mailed
    t.P.recovery = held;
    t.P.noMail = true;
    t.$('#rcEmail').value = 'sb@home.example.test'; t.$('#rcPassword').value = 'old1';
    t.$('#rcSave').click();
    await t.idle();
    expect(t.text('#rcStatus')).toBe('The code could not be sent — tell IT');
    t.P.noMail = false;
    t.$('#rcCode').value = ' ABCD-EFGH-JKMN ';
    t.$('#rcConfirm').click();
    await t.idle();
    expect(t.calls.slice(-1)).toEqual([{ method: 'POST', endpoint: '/api/auth/recovery-email/confirm', payload: { code: 'ABCD-EFGH-JKMN' } }]);
    expect(t.text('#rcStatus')).toBe('Recovery address confirmed');
    expect(t.text('#rcNow')).toBe('A forgotten-password link is emailed to your recovery address: sb@home.example.test');
    expect([t.$('#rcPending').hidden, t.$('#rcCode').value, t.text('#rcHint')]).toEqual([true, '', 'set']);
    expect(t.$('#rcWarn').hidden).toBe(true);

    t.$('#rcPassword').value = 'old1';
    t.$('#rcSave').click();
    await t.idle();
    expect(t.text('#rcStatus')).toBe('No change');

    t.$('#rcEmail').value = ''; t.$('#rcPassword').value = 'old1';
    t.$('#rcSave').click();
    await t.idle();
    expect(t.text('#rcStatus')).toBe('Recovery address removed');
    expect(t.$('#rcWarn').hidden).toBe(false);

    t.P.fail['POST /api/auth/recovery-email'] = [403, 'That is not your current password.'];
    t.$('#rcEmail').value = 'sb@home.example.test'; t.$('#rcPassword').value = 'wrong';
    t.$('#rcSave').click();
    await t.idle();
    expect(t.text('#rcStatus')).toBe('That is not your current password.');
    expect(t.$('#rcSave').disabled).toBe(false);
  });

  test('Password recovery: an address is never markup — it is shown as text; a load failure says so', async () => {
    const t = await boot(SB, { personal: { recovery: { recovery_email: '<img src=x onerror=1>@home.example.test', resetTo: '<img src=x onerror=1>@home.example.test', resetVia: 'recovery', inside: false, required: false } } });
    expect(t.$('#rcNow').querySelector('img')).toBeNull();
    const waiting = await boot(SB, { personal: { recovery: { recovery_email: null, resetTo: 'sb@4lsg.com', resetVia: 'staff', inside: true, required: false, pending: { address: '<img src=x onerror=1>@home.example.test', expires_at: '2030-01-01T00:00:00.000Z' } } } });
    expect([waiting.$('#rcPending').hidden, waiting.$('#rcPending').querySelector('img')]).toEqual([false, null]);   // a request in waiting is shown on load, as text
    expect(waiting.text('#rcPendingNote')).toMatch(/^Waiting to be confirmed: <img src=x onerror=1>@home\.example\.test\./);
    expect(t.text('#rcNow')).toMatch(/<img src=x onerror=1>@home\.example\.test$/);
    const bad = await boot(SB, { personal: { fail: { 'GET /api/auth/recovery-email': [500, 'boom'] } } });
    expect(bad.text('#rcNow')).toBe('Could not load: boom');
    // …and Save stays off: an empty box that never loaded must not remove an address nobody can see
    expect(bad.$('#rcSave').disabled).toBe(true);
    expect(t.$('#rcSave').disabled).toBe(false);
  });

  /*
   * AUTOFILL CONTAINMENT (the comms.html report, 2026-11-05). Nothing else on
   * this page is a form, so a password field outside one lets Chrome's
   * password manager read the whole document as one login form and fill the
   * saved login name into the nearest visible text input before it — here the
   * My Account Username box, whose value a profile save would then write.
   * The three password fields carry their own form with its own username.
   */
  test('Change Password: its fields are in their own form, paired with a hidden username, and #pUsername is outside it', async () => {
    const t = await boot(SB, { personal: {} });
    const form = t.$('#pwCurrent').closest('form');
    expect(form).toBeTruthy();
    expect(t.$('#pwNew').closest('form')).toBe(form);
    expect(t.$('#pwConfirm').closest('form')).toBe(form);
    const all = t.$$('input[autocomplete="username"]');
    expect(all.map((i) => i.id)).toEqual(['peUser', 'pwUser', 'rcUser']);
    const unames = all.slice(1);   // #peUser, the email-change confirmation, has its own test below
    // the Password recovery form: the same containment, its own form and pair
    const rc = t.$('#rcPassword').closest('form');
    expect(rc).toBeTruthy();
    expect(rc).not.toBe(form);
    expect(t.$('#rcEmail').closest('form')).toBe(rc);
    expect(unames[1].closest('form')).toBe(rc);
    expect(unames[1].hidden).toBe(true);
    expect(t.w.getComputedStyle(unames[1]).display).toBe('none');
    expect(unames[1].value).toBe('sb');
    expect(rc.querySelectorAll('button, input[type=submit]').length).toBe(0);
    expect(unames[0].closest('form')).toBe(form);
    expect(unames[0].hidden).toBe(true);
    expect(t.w.getComputedStyle(unames[0]).display).toBe('none');   // never a stray empty box
    expect(unames[0].value).toBe('sb');           // filled by renderProfile
    expect(t.$('#pUsername').closest('form')).toBe(null);
    // A manager's fill-and-submit must not change the password.
    const n = t.calls.length;
    const ev = new t.w.Event('submit', { bubbles: true, cancelable: true });
    form.dispatchEvent(ev);
    await t.idle();
    expect(ev.defaultPrevented).toBe(true);
    expect(t.calls.length).toBe(n);
  });

  test('Email Signature: the owned sender loads, edits PUT to its id, the preview follows the HTML', async () => {
    const t = await boot(SB, { personal: { signatures: [{ id: 12, email: 'sb@mdbl.com', from_name: 'Shoshana', signature_html: '<b>SB</b>', signature_text: 'SB' }] } });
    expect(t.$('#sigEditor').style.display).toBe('');
    expect(t.text('#sigHint')).toBe('sb@mdbl.com');
    expect(t.$('#sigHtml').value).toBe('<b>SB</b>');
    t.type(t.$('#sigHtml'), '<i>Shoshana</i>');
    expect(t.$('#sigPreview').srcdoc).toContain('<i>Shoshana</i>');
    t.$('#sigText').value = 'Shoshana';
    const n = t.calls.length;
    t.$('#sigSave').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([{ method: 'PUT', endpoint: '/api/me/signatures/12', payload: { signature_html: '<i>Shoshana</i>', signature_text: 'Shoshana' } }]);
    expect(t.text('#sigStatus')).toBe('Signature saved');
  });

  test('Email Signature: the preview is a frame that may run nothing; the server\'s refusal is shown as text', async () => {
    const said = 'Signature (HTML) not saved. <img src=x onerror=x> is not allowed.';
    const t = await boot(SB, { personal: { signatures: [{ id: 12, email: 'sb@mdbl.com', signature_html: '<b>SB</b>', signature_text: 'SB' }], fail: { 'PUT /api/me/signatures/12': [400, said] } } });
    expect([t.$('#sigPreview').tagName, t.$('#sigPreview').getAttribute('sandbox')]).toEqual(['IFRAME', '']);
    t.$('#sigSave').click();
    await t.idle();
    expect([t.$('#sigStatus').textContent, t.$('#sigStatus').children.length]).toEqual([said, 0]);
    expect(t.$('#sigStatus').className).toContain('err');
  });

  test('Email Signature: a stored one that is not allowed is there as text to fix, and says so until it is saved', async () => {
    const t = await boot(SB, { personal: { signatures: [
      { id: 12, email: 'sb@mdbl.com', signature_html: '', signature_blocked: true, signature_html_raw: '<b onclick="x">SB</b>', signature_text: 'SB' },
      { id: 13, email: 'two@mdbl.com', signature_html: '<i>2</i>', signature_text: '2' }] } });
    expect(t.$('#sigHtml').value).toBe('<b onclick="x">SB</b>');
    expect(t.text('#sigStatus')).toContain('holds HTML that is not allowed');
    const pick = (id) => { t.$('#sigCred').value = id; t.$('#sigCred').dispatchEvent(new t.w.Event('change', { bubbles: true })); };
    pick('13');
    expect([t.$('#sigHtml').value, t.text('#sigStatus')]).toEqual(['<i>2</i>', '']);
    pick('12');
    expect(t.text('#sigStatus')).toContain('holds HTML that is not allowed');
    t.type(t.$('#sigHtml'), '<b>SB</b>');
    t.$('#sigSave').click();
    await t.idle();
    pick('13'); pick('12');
    expect([t.$('#sigHtml').value, t.text('#sigStatus')]).toEqual(['<b>SB</b>', '']);
  });

  test('Email Signature: no owned sender says so (and names the default sender)', async () => {
    const t = await boot(SB, { personal: { signatures: [], defaultEmail: 'billing@4lsg.com' } });
    expect(t.$('#sigEditor').style.display).toBe('none');
    expect(t.text('#sigEmpty')).toContain('Your default sender is billing@4lsg.com');
  });

  test('Booking Calendars: loads the list and the self calendar, saves through PATCH, shows the normalized list', async () => {
    const t = await boot(SB);
    expect(t.$('#fbCals').value).toBe('a@4lsg.com');
    expect(t.text('#fbSelfCal')).toBe('cal-5@group.calendar.google.com');
    t.$('#fbCals').value = ' b@4lsg.com \n\nb@4lsg.com\nc@4lsg.com';
    const n = t.calls.length;
    t.$('#fbSave').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([{ method: 'PATCH', endpoint: '/api/users/5/freebusy-calendars', payload: { calendar_ids: ['b@4lsg.com', 'b@4lsg.com', 'c@4lsg.com'] } }]);
    expect(t.$('#fbCals').value).toBe('b@4lsg.com\nc@4lsg.com');
    expect(t.text('#fbStatus')).toBe('Saved');
  });

  test('the accordion: everything starts collapsed; opening one closes the others', async () => {
    const t = await boot(SB);
    const secs = t.$$('.section');
    expect(secs.every((s) => s.classList.contains('collapsed'))).toBe(true);
    secs[0].querySelector('.sec-head').click();
    expect(secs.map((s) => s.classList.contains('collapsed'))).toEqual([false, true, true, true, true, true]);
    t.$('#myAccessSection .sec-head').click();
    expect(secs.map((s) => s.classList.contains('collapsed'))).toEqual([true, true, true, true, false, true]);
    t.$('#myAccessSection .sec-head').click();
    expect(secs.every((s) => s.classList.contains('collapsed'))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('My access', () => {
  test('a grantee: their mailboxes and lines with Read / Send / Manage; inactive ones marked; no role text', async () => {
    W.mbGrant(RENA, 1, { can_read: true, can_send: true });
    W.mbGrant(RENA, 3, { can_read: true });
    W.mbGrant(RENA, 2, { can_send: true });
    W.grant(RENA, 3, { can_read: true, can_send: true });
    W.grant(RENA, 7, { can_read: true });
    W.grant(RENA, 6, { can_send: true }); // send-only: /readable does not list it (route rule)
    const t = await boot(RENA);
    expect(t.maRows('Mailboxes')).toEqual([
      ['Billing billing@4lsg.com', '✓', '✓', '—'],
      ['Old box inactive old@mdbl.com', '✓', '—', '—'],
      ['stuart@4lsg.com', '—', '✓', '—'],
    ]);
    expect(t.maRows('Phone lines')).toEqual([
      ['Rena (248) 965-5355', '✓', '✓', '—'],
      ['retired inactive (248) 000-0007', '✓', '—', '—'],
    ]);
    expect(t.$$('#maBody .badge.off').map((b) => b.textContent)).toEqual(['inactive', 'inactive']);
    expect(t.text('#maBody')).not.toMatch(/via role/);
    expect(t.text('#maHint')).toBe('3 mailboxes · 2 phone lines');
    expect(t.$('#manageAccessSection').hidden).toBe(true);
  });

  test('an attorney: every channel reads "via role (attorney)" — not a grant; Send / Manage from their grant rows', async () => {
    W.mbGrant(SS, 2, { can_read: true, can_send: true });
    W.grant(SS, 1, { can_read: true, can_send: true });
    const t = await boot(SS);
    expect(t.maRows('Mailboxes')).toEqual([
      ['Billing billing@4lsg.com', 'via role (attorney)', '—', '—'],
      ['Old box inactive old@mdbl.com', 'via role (attorney)', '—', '—'],
      ['Shoshana shoshana@mdbl.com', 'via role (attorney)', '—', '—'],
      ['stuart@4lsg.com', 'via role (attorney)', '✓', '—'],
    ]);
    expect(t.maRows('Phone lines').map((r) => r[1])).toEqual(Array(6).fill('via role (attorney)'));
    expect(t.maRows('Phone lines').filter((r) => r[2] === '✓').map((r) => r[0])).toEqual(['Stuart (248) 559-2400']);
    expect(t.$$('#maBody .yc-hint').map((h) => h.textContent.replace(/\s+/g, ' ').trim())).toEqual([
      '“via role”: your attorney role reads every one of these without a grant — it is not a grant; sending and managing still need one.',
      '“via role”: your attorney role reads every one of these without a grant — it is not a grant; sending and managing still need one.',
    ]);
    // role-only: no Manage access
    expect(t.$('#manageAccessSection').hidden).toBe(true);
  });

  test('a superuser: one line instead of tables, and no Manage access (Admin owns their grant edits)', async () => {
    const t = await boot(SU);
    expect(t.$('#maBody table')).toBe(null);
    expect(t.text('#maBody')).toBe('You are a superuser: you can read, send from and manage every mailbox and phone line without a grant. Grants are managed in Admin → Channels.');
    expect(t.text('#maHint')).toBe('superuser');
    expect(t.$('#manageAccessSection').hidden).toBe(true);
    expect(t.calls.filter((c) => /\/grants/.test(c.endpoint))).toEqual([]);
  });

  test('open to Everyone: those ticks say "through Everyone", one note says what that means; a grant by name does not', async () => {
    W.mbGrant(EVERYONE, 1, { can_read: true, can_send: true });
    W.mbGrant(RENA, 1, { can_read: true });          // read by name, send through Everyone
    W.mbGrant(EVERYONE, 4, { can_read: true });
    W.mbGrant(RENA, 4, { can_read: true });          // both: hers by name
    W.grant(EVERYONE, 3, { can_read: true });
    const t = await boot(RENA);
    expect(t.maRows('Mailboxes')).toEqual([
      ['Billing billing@4lsg.com', '✓', '✓ through Everyone', '—'],
      ['Shoshana shoshana@mdbl.com', '✓', '—', '—'],
    ]);
    expect(t.maRows('Phone lines')).toEqual([['Rena (248) 965-5355', '✓ through Everyone', '—', '—']]);
    expect(t.$$('#maBody .yc-hint').map((h) => h.textContent)).toEqual(Array(2).fill('“through Everyone”: it is open to all staff; it was not given to you by name.'));
    expect(t.$('#manageAccessSection').hidden).toBe(true);
    // an attorney reads by role; only the Send is through Everyone
    const a = await boot(SS);
    expect(a.maRows('Mailboxes')[0]).toEqual(['Billing billing@4lsg.com', 'via role (attorney)', '✓ through Everyone', '—']);
    expect(a.maRows('Phone lines').some((r) => /Everyone/.test(r.join()))).toBe(false);
  });

  test('nothing shared: says so for both', async () => {
    const t = await boot(NOBODY);
    expect(t.maRows('Mailboxes')).toBe(null);
    expect(t.words(t.$('#maBody'))).toBe('Mailboxes No mailboxes are shared with you. Phone lines No phone lines are shared with you.');
    expect(t.text('#maHint')).toBe('0 mailboxes · 0 phone lines');
  });

  test('a failed read shows the server\'s message verbatim; the other table still renders', async () => {
    W.failMailboxList = 'mailbox store is down for maintenance';
    W.grant(RENA, 3, { can_read: true });
    const t = await boot(RENA);
    expect(t.text('#maBody .status.err')).toBe("Couldn't load your mailboxes: mailbox store is down for maintenance");
    expect(t.maRows('Phone lines')).toEqual([['Rena (248) 965-5355', '✓', '—', '—']]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('Manage access', () => {
  const box4 = () => {
    const mine = W.mbGrant(SB, 4, { can_read: true, can_send: true, can_manage: true });
    const rena = W.mbGrant(RENA, 4, { can_read: true });
    W.mbGrant(RENA, 1, { can_read: true }); // another box — never on this card
    return { mine, rena };
  };

  test('visibility: shown only to a non-superuser holding a can_manage GRANT', async () => {
    box4();
    W.mbGrant(SS, 2, { can_read: true });     // attorney without manage: role-only
    W.mbGrant(RENA, 3, { can_read: true });   // read-only grantee
    for (const [me, shown] of [[SU, false], [SS, false], [RENA, false], [NOBODY, false], [SB, true]]) {
      const t = await boot(me);
      expect([me, t.$('#manageAccessSection').hidden]).toEqual([me, !shown]);
      expect(t.$$('.mg-card').length).toBe(shown ? 1 : 0);
    }
  });

  test('a card per managed channel lists its grants (GET …/grants), with you, granted-by and the flags', async () => {
    const g = box4();
    const t = await boot(SB);
    expect(t.calls.filter((c) => /grants/.test(c.endpoint))).toEqual([{ method: 'GET', endpoint: '/api/mailboxes/4/grants', payload: null }]);
    expect(t.text('#mgHint')).toBe('1 channel');
    const card = t.card('mailbox:4');
    expect(t.words(card.querySelector('h3'))).toBe('Shoshana Mailbox · shoshana@mdbl.com');
    expect([...card.querySelectorAll('tbody tr')].map((tr) => tr.dataset.grant)).toEqual([String(g.rena), String(g.mine)]);
    expect(t.words(t.grantTr('mailbox:4', g.mine).querySelector('.yc-acc-name'))).toBe('Shoshana you granted by IT');
    const flags = (id) => ['can_read', 'can_send', 'can_manage'].map((f) => t.flagBox('mailbox:4', id, f).checked);
    expect(flags(g.mine)).toEqual([true, true, true]);
    expect(flags(g.rena)).toEqual([true, false, false]);
    // each tick's cell names its flag: the phone layout hides the header and shows these labels
    expect(['can_read', 'can_send', 'can_manage'].map((f) => t.flagBox('mailbox:4', g.mine, f).closest('td').dataset.label))
      .toEqual(['Read', 'Send', 'Manage']);
  });

  test('names are text, never markup: a hostile grantee name and granted-by username render inert', async () => {
    const g = box4();
    W.T.users.find((u) => u.user === RENA).user_name = '<img src=x onerror="window.__xss=1">Rena';
    W.T.users.find((u) => u.user === SU).username = '<b class="gb">IT</b>';
    const t = await boot(SB);
    const name = t.grantTr('mailbox:4', g.rena).querySelector('.yc-acc-name');
    expect(name.querySelector('img, b')).toBeNull();
    expect(t.words(name)).toBe('<img src=x onerror="window.__xss=1">Rena granted by <b class="gb">IT</b>');
  });

  test('the Add picker: active staff only, never automations, never someone already granted', async () => {
    box4();
    const t = await boot(SB);
    const opts = [...t.card('mailbox:4').querySelectorAll('select[data-acc-user] option')].map((o) => [o.value, o.textContent]);
    expect(opts).toEqual([['6', 'Fred'], ['9', 'Nobody'], ['31', 'Phantom'], ['1', 'Stuart']]);
    // the staff list changed under the open card: its next read offers what it says now
    t.w.firmData.users = t.w.firmData.users.filter((u) => u.user === 9);
    t.card('mailbox:4').querySelector('[data-acc-all="can_read"]').click();
    await t.idle();
    expect([...t.card('mailbox:4').querySelectorAll('select[data-acc-user] option')].map((o) => o.value)).toEqual(['9']);
  });

  test('add: POST {user, can_read, can_send, can_manage} to the mailbox; the route stores it; the card re-reads', async () => {
    box4();
    const t = await boot(SB);
    const card = t.card('mailbox:4');
    card.querySelector('select[data-acc-user]').value = '9';
    card.querySelector('input[data-acc-new="can_send"]').checked = true;
    const n = t.calls.length;
    card.querySelector('button[data-acc-act="add"]').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([
      { method: 'POST', endpoint: '/api/mailboxes/4/grants', payload: { user: 9, can_read: true, can_send: true, can_manage: false } },
      { method: 'GET', endpoint: '/api/mailboxes/4/grants', payload: null },
    ]);
    const row = W.T.channel_grants.find((x) => x.user === NOBODY);
    expect(row).toMatchObject({ channel_type: 'mailbox', channel_id: 4, can_read: 1, can_send: 1, can_manage: 0, granted_by: SB });
    expect(t.grantTr('mailbox:4', row.id)).not.toBe(null);
    expect(t.text('.mg-card[data-mg="mailbox:4"] [data-acc-msg]')).toBe('Access granted');
    expect([...t.card('mailbox:4').querySelectorAll('select[data-acc-user] option')].map((o) => o.value)).toEqual(['6', '31', '1']);
  });

  test('Everyone (all staff): one entry above the people, Read and Send only; the ticks POST, PATCH and DELETE; My access follows', async () => {
    box4();
    const t = await boot(SB);
    const all = () => t.card('mailbox:4').querySelector('.yc-acc-all');
    const tickAll = async (flag) => { const n = t.calls.length; all().querySelector(`[data-acc-all="${flag}"]`).click(); await t.idle(); return t.calls.slice(n).filter((c) => c.method !== 'GET').map((c) => [c.method, c.endpoint, c.payload]); };
    const state = () => [...all().querySelectorAll('input')].map((i) => [i.dataset.accAll, i.checked, i.disabled]);
    expect(t.words(all())).toBe('Everyone (all staff) Read Send Every staff member, now and in future, gets what is ticked here; untick both to take it away. Manage is always given by name.');
    expect([all().querySelector('.yc-flabel').textContent, all().querySelectorAll('.yc-hint').length]).toEqual(['Everyone (all staff)', 1]);
    expect(state()).toEqual([['can_read', false, false], ['can_send', false, false]]);
    // eslint-disable-next-line no-bitwise
    expect(all().compareDocumentPosition(t.card('mailbox:4').querySelector('table')) & t.w.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const url = '/api/mailboxes/4/grants';
    expect(await tickAll('can_send')).toEqual([['POST', url, { everyone: true, can_read: false, can_send: true }]]);
    const row = W.T.channel_grants.find((g) => g.user === EVERYONE);
    expect(row).toMatchObject({ channel_type: 'mailbox', channel_id: 4, can_read: 0, can_send: 1, can_manage: 0, granted_by: SB });
    expect(state()).toEqual([['can_read', false, false], ['can_send', true, false]]);
    expect([...t.card('mailbox:4').querySelectorAll('tbody tr .yc-acc-name')].map((x) => t.words(x))).toEqual(['Rena granted by IT', 'Shoshana you granted by IT']);
    expect([...t.card('mailbox:4').querySelectorAll('select[data-acc-user] option')].map((o) => o.value)).toEqual(['6', '9', '31', '1']);
    expect(await tickAll('can_read')).toEqual([['PATCH', `${url}/${row.id}`, { can_read: true }]]);
    expect(await tickAll('can_send')).toEqual([['PATCH', `${url}/${row.id}`, { can_send: false }]]);
    expect(await tickAll('can_read')).toEqual([['DELETE', `${url}/${row.id}`, null]]);
    expect(W.T.channel_grants.some((g) => g.user === EVERYONE)).toBe(false);
    expect(state()).toEqual([['can_read', false, false], ['can_send', false, false]]);
    expect(t.confirms).toEqual([]);
  });

  test('Everyone, on a line held by Manage alone: ticking it shows in My access at once; a refusal is shown, and with Manage gone nothing is left to tick', async () => {
    const mine = W.grant(SB, 3, { can_manage: true });
    const t = await boot(SB);                          // no Read: /readable does not list the line, so no card
    expect(t.card('phone_line:3')).toBe(null);
    W.grantRow(mine).can_send = 1;
    W.grant(EVERYONE, 3, { can_read: true });          // someone opens it to all staff
    const u = await boot(SB);
    expect(u.maRows('Phone lines')).toEqual([['Rena (248) 965-5355', '✓ through Everyone', '✓', '✓']]);
    const tick = (flag) => u.card('phone_line:3').querySelector(`[data-acc-all="${flag}"]`);
    expect([tick('can_read').checked, u.text('.mg-card tbody')]).toEqual([true, expect.stringMatching(/^Shoshana/)]);
    W.grantRow(mine).can_manage = 0;                   // Manage taken away behind the page
    tick('can_send').click();
    await u.idle();
    expect(['can_read', 'can_send'].map((f) => [tick(f).checked, tick(f).disabled])).toEqual([[false, true], [false, true]]);
    expect(u.text('.mg-card[data-mg="phone_line:3"] [data-acc-msg]')).toBe("Manage permission required on this phone line. Couldn't load access: Manage permission required on this phone line");
    W.grantRow(mine).can_manage = 1;
    const v = await boot(SB);
    v.card('phone_line:3').querySelector('[data-acc-all="can_read"]').click(); // the last tick: removed, and with it SB's own Read
    await v.idle();
    expect(W.T.channel_grants.map((g) => g.user)).toEqual([SB]);
    expect(v.maRows('Phone lines')).toBe(null);
  });

  describe('a change refused, or its answer lost: the card reads what is stored again and says why', () => {
    const KEY = 'mailbox:4'; const url = '/api/mailboxes/4/grants';
    const start = async () => {
      const g = box4();
      const t = await boot(SB);
      const all = (f) => t.card(KEY).querySelector(`[data-acc-all="${f}"]`);
      return {
        t, g, all,
        ticks: () => ['can_read', 'can_send'].map((f) => [all(f).checked, all(f).disabled]),
        rena: () => ['can_read', 'can_send', 'can_manage'].map((f) => t.flagBox(KEY, g.rena, f).checked),
        msg: () => t.text(`.mg-card[data-mg="${KEY}"] [data-acc-msg]`),
        press: async (el) => { const n = t.calls.length; el.click(); await t.idle(); return t.calls.slice(n).filter((c) => c.method !== 'GET').map((c) => [c.method, c.endpoint, c.payload]); },
        loseNext: () => { const real = t.w.apiSend; t.w.apiSend = async (e, m = 'GET', p = null) => { const r = await real(e, m, p); if (m === 'GET') return r; t.w.apiSend = real; throw new TypeError('Failed to fetch'); }; },
      };
    };
    const stored = () => W.T.channel_grants.filter((x) => x.user === EVERYONE).map((x) => [x.can_read, x.can_send]);

    test('Everyone, opened by someone else meanwhile (409): theirs is shown, the next tick is a PATCH', async () => {
      const c = await start();
      const id = W.mbGrant(EVERYONE, 4, { can_read: true, can_send: true });
      expect(await c.press(c.all('can_read'))).toEqual([['POST', url, { everyone: true, can_read: true, can_send: false }]]);
      expect(c.ticks()).toEqual([[true, false], [true, false]]);
      expect(c.msg()).toBe('Someone else changed this meanwhile. Everyone (all staff) already has a grant on this mailbox — edit it instead. What is shown now is what is stored.');
      expect(await c.press(c.all('can_read'))).toEqual([['PATCH', `${url}/${id}`, { can_read: false }]]);
      expect([c.ticks(), stored(), c.msg()]).toEqual([[[false, false], [true, false]], [[0, 1]], 'Access updated']);
    });

    test('Everyone, taken away by someone else meanwhile (404): shown gone, the next tick is a POST', async () => {
      const id = W.mbGrant(EVERYONE, 4, { can_read: true });
      const c = await start();
      W.T.channel_grants = W.T.channel_grants.filter((x) => x.id !== id);
      expect(await c.press(c.all('can_read'))).toEqual([['DELETE', `${url}/${id}`, null]]);
      expect(c.ticks()).toEqual([[false, false], [false, false]]);
      expect(c.msg()).toBe('Someone else changed this meanwhile. Grant not found on this mailbox. What is shown now is what is stored.');
      expect(await c.press(c.all('can_send'))).toEqual([['POST', url, { everyone: true, can_read: false, can_send: true }]]);
      expect([c.ticks(), stored()]).toEqual([[[false, false], [true, false]], [[0, 1]]]);
    });

    test('Everyone, the answer lost on the way back: shown as it landed, the next tick is a DELETE', async () => {
      const c = await start();
      c.loseNext();
      await c.press(c.all('can_read'));
      expect([c.ticks(), c.msg()]).toEqual([[[true, false], [false, false]], 'Failed to fetch. What is shown now is what is stored.']);
      expect((await c.press(c.all('can_read'))).map((w) => w[0])).toEqual(['DELETE']);
      expect([c.ticks(), stored()]).toEqual([[[false, false], [false, false]], []]);
    });

    test('a person\'s boxes: the answer lost, and the grant gone meanwhile', async () => {
      const c = await start();
      W.grantRow(c.g.rena).can_send = 1; // someone else, meanwhile
      c.loseNext();
      await c.press(c.t.flagBox(KEY, c.g.rena, 'can_manage'));
      expect([c.rena(), c.msg()]).toEqual([[true, true, true], 'Failed to fetch. What is shown now is what is stored.']);
      W.T.channel_grants = W.T.channel_grants.filter((x) => x.id !== c.g.rena);
      await c.press(c.t.flagBox(KEY, c.g.rena, 'can_send'));
      expect(c.t.grantTr(KEY, c.g.rena)).toBe(null);
      expect(c.msg()).toBe('Someone else changed this meanwhile. Grant not found on this mailbox. What is shown now is what is stored.');
    });

    test('a person\'s tick still on its way when the card is redrawn: it shows once it has landed', async () => {
      const c = await start();
      let go; const gate = new Promise((r) => { go = r; });
      const real = c.t.w.apiSend;
      c.t.w.apiSend = async (e, m = 'GET', p = null) => { if (m === 'PATCH') await gate; if (m === 'POST') throw Object.assign(new Error('No.'), { status: 400 }); return real(e, m, p); };
      c.t.flagBox(KEY, c.g.rena, 'can_send').click();
      await c.press(c.all('can_read')); // refused: the card is drawn again, before the first write is stored
      expect([c.rena(), c.msg()]).toEqual([[true, false, false], 'No. What is shown now is what is stored.']);
      go();
      await c.t.idle();
      expect([c.rena(), c.msg()]).toEqual([[true, true, false], 'Access updated']);
    });

    test('… and when it cannot be read again, the card says that, not "Access updated"', async () => {
      const c = await start();
      const real = c.t.w.apiSend; let go; const gate = new Promise((r) => { go = r; });
      c.t.w.apiSend = async (e, m = 'GET', p = null) => { if (m === 'PATCH') await gate; if (m === 'POST' || (m === 'GET' && /\/grants$/.test(e))) throw new Error('down'); return real(e, m, p); };
      c.t.flagBox(KEY, c.g.rena, 'can_send').click();
      await c.press(c.all('can_read'));
      go();
      await c.t.idle();
      expect(c.msg()).toBe("down. Couldn't load access: down"); // the first word is the Everyone tick's own refusal, still unsaid otherwise
      expect(W.grantRow(c.g.rena).can_send).toBe(1);
    });

    /** Each write is stored when it is sent; its answer waits in `held` for its turn. */
    const holdAnswers = (t) => {
      const held = []; const real = t.w.apiSend;
      t.w.apiSend = async (e, m = 'GET', p = null) => { const r = await real(e, m, p); if (m !== 'GET') await new Promise((go) => held.push(go)); return r; };
      return held;
    };
    test.each([
      ['two ticks of a person', {}, ['can_send', 'can_manage'], [1, 1, 1]],
      ['two unticks of a person', { can_send: 1, can_manage: 1 }, ['can_send', 'can_manage'], [1, 0, 0]],
      ['Everyone, then a person', {}, ['all', 'can_manage'], [1, 0, 1]],
      ['a person, then Everyone', {}, ['can_manage', 'all'], [1, 0, 1]],
    ])('%s, the later one answered first: what is shown is what is stored', async (_n, flags, press, left) => {
      const c = await start();
      const row = W.grantRow(c.g.rena);
      Object.assign(row, { can_read: 1, can_send: 0, can_manage: 0, ...flags });
      c.t.w.eval(`_mgCards.get('${KEY}').access.reload()`);
      await c.t.idle();
      const held = holdAnswers(c.t);
      for (const x of press) await c.press(x === 'all' ? c.all('can_send') : c.t.flagBox(KEY, c.g.rena, x));
      expect(held).toHaveLength(2);
      for (const go of held.reverse()) { go(); await c.t.idle(); }
      const now = W.grantRow(c.g.rena);
      expect([[now.can_read, now.can_send, now.can_manage].map(Number), c.rena()]).toEqual([left, left.map(Boolean)]);
      if (press.includes('all')) expect([stored(), c.ticks()]).toEqual([[[0, 1]], [[false, false], [true, false]]]);
      expect(c.t.flagBox(KEY, c.g.rena, 'can_send').disabled).toBe(false);
    });

    test('the later tick answered while the earlier one is still on its way: that box stays pressed and held', async () => {
      const c = await start();
      const real = c.t.w.apiSend; let go; const gate = new Promise((r) => { go = r; });
      c.t.w.apiSend = async (e, m = 'GET', p = null) => { if (p && 'can_send' in p) await gate; return real(e, m, p); };
      await c.press(c.t.flagBox(KEY, c.g.rena, 'can_send'));
      await c.press(c.t.flagBox(KEY, c.g.rena, 'can_manage'));
      expect([Number(W.grantRow(c.g.rena).can_send), c.rena(), c.t.flagBox(KEY, c.g.rena, 'can_send').disabled]).toEqual([0, [true, true, true], true]);
      go();
      await c.t.idle(); await c.t.idle();
      expect([Number(W.grantRow(c.g.rena).can_send), c.rena()]).toEqual([1, [true, true, true]]);
    });

    /** Two mailboxes managed here; the first PATCH waits for go(). */
    const two = async () => {
      const g = box4();
      W.mbGrant(SB, 1, { can_manage: true });
      const t = await boot(SB);
      let go; const gate = new Promise((r) => { go = r; });
      const real = t.w.apiSend; let first = true;
      t.w.apiSend = async (e, m = 'GET', p = null) => { if (m === 'PATCH' && first) { first = false; await gate; } return real(e, m, p); };
      const all = (key, f) => t.card(key).querySelector(`[data-acc-all="${f}"]`);
      const msg = (key) => t.text(`.mg-card[data-mg="${key}"] [data-acc-msg]`);
      return { t, g, go, all, msg };
    };

    test('another card\'s change leaves this card alone, its tick still on its way; when that lands the box shows what is stored and the card says "Access updated"', async () => {
      const { t, g, go, all, msg } = await two();
      t.flagBox(KEY, g.rena, 'can_send').click();
      const old = t.card(KEY);
      all('mailbox:1', 'can_read').click(); // another card's Everyone: both sections are read again, before the first is stored
      await new Promise((r) => setTimeout(r, 60));
      const sent = t.flagBox(KEY, g.rena, 'can_send');
      expect([t.card(KEY) === old, sent.checked, sent.disabled, W.grantRow(g.rena).can_send]).toEqual([true, true, true, 0]);
      go();
      await t.idle();
      expect(W.grantRow(g.rena).can_send).toBe(1);
      expect([sent.checked, sent.disabled, msg(KEY)]).toEqual([true, false, 'Access updated']);
    });

    test('… and "Access updated" is not said over a card that could not be read', async () => {
      const { t, g, go, all, msg } = await two();
      t.flagBox(KEY, g.rena, 'can_send').click();
      all(KEY, 'can_read').click(); // this card's own Everyone: its people are drawn again
      await new Promise((r) => setTimeout(r, 60));
      const real = t.w.apiSend;
      t.w.apiSend = async (e, m = 'GET', p = null) => { if (e === url && m === 'GET') throw new Error('down'); return real(e, m, p); };
      go();
      await t.idle();
      expect(msg(KEY)).toBe("Couldn't load access: down");
    });

    test('… and a refusal that does: the server\'s words are on the card there is now', async () => {
      const { t, g, go, all, msg } = await two();
      t.flagBox(KEY, g.rena, 'can_send').click();
      all('mailbox:1', 'can_read').click();
      await new Promise((r) => setTimeout(r, 60));
      W.T.channel_grants = W.T.channel_grants.filter((x) => x.id !== g.rena);
      go();
      await t.idle();
      expect(t.grantTr(KEY, g.rena)).toBe(null);
      expect(msg(KEY)).toBe('Someone else changed this meanwhile. Grant not found on this mailbox. What is shown now is what is stored.');
    });

    test('a refusal on one card outlives another card\'s change, until that card is changed again', async () => {
      const { t, g, go, all, msg } = await two();
      go();
      W.T.channel_grants = W.T.channel_grants.filter((x) => x.id !== g.rena);
      t.flagBox(KEY, g.rena, 'can_send').click();
      await t.idle();
      const words = 'Someone else changed this meanwhile. Grant not found on this mailbox. What is shown now is what is stored.';
      expect(msg(KEY)).toBe(words);
      all('mailbox:1', 'can_read').click();
      await t.idle();
      expect([msg(KEY), msg('mailbox:1')]).toEqual([words, 'Access updated']);
      all(KEY, 'can_read').click();
      await t.idle();
      expect(msg(KEY)).toBe('Access updated');
      all('mailbox:1', 'can_read').click();
      await t.idle();
      expect(msg(KEY)).toBe('Access updated');
    });

    test('a refusal reads My access again too', async () => {
      const c = await start();
      const mine = () => c.t.maRows('Mailboxes').map((r) => r.slice(1));
      expect(mine()).toEqual([['✓', '✓', '✓']]);
      W.grantRow(c.g.mine).can_send = 0; W.grantRow(c.g.mine).can_manage = 0; // behind the page
      await c.press(c.t.flagBox(KEY, c.g.rena, 'can_send'));
      expect(mine()).toEqual([['✓', '—', '—']]);
      expect(c.msg()).toMatch(/^Manage permission required on this mailbox\. /); // and the card still says why
    });

    test('Add: someone else added them first (409) → their grant is shown and the form works again; Remove: gone already (404) → shown gone', async () => {
      const c = await start();
      const card = () => c.t.card(KEY);
      card().querySelector('select[data-acc-user]').value = '9';
      const id = W.mbGrant(NOBODY, 4, { can_read: true, can_send: true });
      expect((await c.press(card().querySelector('button[data-acc-act="add"]'))).map((w) => w[0])).toEqual(['POST']);
      expect([c.t.flagBox(KEY, id, 'can_send').checked, card().querySelector('button[data-acc-act="add"]').disabled]).toEqual([true, false]);
      expect(c.msg()).toMatch(/^Someone else changed this meanwhile\. .*What is shown now is what is stored\.$/);
      W.T.channel_grants = W.T.channel_grants.filter((x) => x.id !== id);
      expect((await c.press(c.t.grantTr(KEY, id).querySelector('button[data-acc-act="remove"]'))).map((w) => w[0])).toEqual(['DELETE']);
      expect(c.t.grantTr(KEY, id)).toBe(null);
      expect(c.msg()).toBe('Someone else changed this meanwhile. Grant not found on this mailbox. What is shown now is what is stored.');
    });

    test.each([['a person\'s box', (c) => c.t.flagBox(KEY, c.g.rena, 'can_send')], ['Everyone\'s', (c) => c.all('can_send')]])('%s: the keyboard stays on it after a refusal redrew the card — unless the person has gone elsewhere', async (_who, box) => {
      const c = await start();
      c.loseNext();
      box(c).focus();
      await c.press(box(c));
      expect(c.msg()).toMatch(/^Failed to fetch\./);
      expect([c.t.d.activeElement === box(c), box(c).disabled]).toEqual([true, false]);
      let go; const gate = new Promise((r) => { go = r; });
      c.t.w.apiSend = ((real) => async (e, m = 'GET', p = null) => { if (m !== 'GET') { await gate; throw new Error('No'); } return real(e, m, p); })(c.t.w.apiSend);
      box(c).click();
      c.t.$('#pDefaultEmail').focus();
      go();
      await c.t.idle();
      expect([c.msg().slice(0, 3), c.t.d.activeElement.id]).toEqual(['No.', 'pDefaultEmail']);
    });
  });

  test('add: no box ticked stays local; a refusal shows the server\'s words', async () => {
    box4();
    const t = await boot(SB);
    let card = t.card('mailbox:4');
    card.querySelector('input[data-acc-new="can_read"]').checked = false;
    let n = t.calls.length;
    card.querySelector('button[data-acc-act="add"]').click();
    await t.idle();
    expect(t.calls.length).toBe(n);
    expect(t.text('.mg-card[data-mg="mailbox:4"] [data-acc-msg]')).toBe('Tick at least one of Read, Send, Manage.');
    card = t.card('mailbox:4');
    card.querySelector('input[data-acc-new="can_read"]').checked = true;
    card.querySelector('select[data-acc-user]').value = '31'; // active in firm-data, unknown to the DB
    n = t.calls.length;
    card.querySelector('button[data-acc-act="add"]').click();
    await t.idle();
    expect(t.since(n)).toEqual(['POST /api/mailboxes/4/grants', 'GET /api/mailboxes/4/grants', 'GET /api/mailboxes', 'GET /api/phone-lines/readable']);
    expect(t.text('.mg-card[data-mg="mailbox:4"] [data-acc-msg]')).toBe('user 31 does not exist. What is shown now is what is stored.');
    expect(t.card('mailbox:4').querySelector('button[data-acc-act="add"]').disabled).toBe(false);
  });

  test('toggle: PATCH just the one flag; the route stores it', async () => {
    const g = box4();
    const t = await boot(SB);
    const n = t.calls.length;
    t.tick(t.flagBox('mailbox:4', g.rena, 'can_send'));
    await t.idle();
    expect(t.calls.slice(n)).toEqual([{ method: 'PATCH', endpoint: `/api/mailboxes/4/grants/${g.rena}`, payload: { can_send: true } }]);
    expect(W.grantRow(g.rena)).toMatchObject({ can_read: 1, can_send: 1, can_manage: 0 });
    expect(t.text('.mg-card[data-mg="mailbox:4"] [data-acc-msg]')).toBe('Access updated');
    expect(t.confirms).toEqual([]);
  });

  test('toggle: the last tick cannot go (no call); Remove is the way', async () => {
    const g = box4();
    const t = await boot(SB);
    const n = t.calls.length;
    const box = t.flagBox('mailbox:4', g.rena, 'can_read');
    t.tick(box);
    await t.idle();
    expect(t.calls.length).toBe(n);
    expect(box.checked).toBe(true);
    expect(t.text('.mg-card[data-mg="mailbox:4"] [data-acc-msg]')).toBe('A grant keeps at least one box ticked — use Remove to take access away.');
  });

  test('toggle: a refusal is shown in the server\'s words; with Manage revoked behind the page no box is left', async () => {
    const g = box4();
    const t = await boot(SB);
    W.grantRow(g.mine).can_manage = 0; // another manager / an SU took it away meanwhile
    const box = t.flagBox('mailbox:4', g.rena, 'can_manage');
    const n = t.calls.length;
    t.tick(box);
    await t.idle();
    expect(t.since(n)).toEqual([`PATCH /api/mailboxes/4/grants/${g.rena}`, 'GET /api/mailboxes/4/grants', 'GET /api/mailboxes', 'GET /api/phone-lines/readable']);
    expect(t.grantTr('mailbox:4', g.rena)).toBe(null);
    expect(t.text('.mg-card[data-mg="mailbox:4"] [data-acc-msg]')).toBe("Manage permission required on this mailbox. Couldn't load access: Manage permission required on this mailbox");
    expect(W.grantRow(g.rena).can_manage).toBe(0);
  });

  test('remove: confirm names the person; yes → DELETE; no → nothing', async () => {
    const g = box4();
    const t = await boot(SB, { confirmAnswer: false });
    let n = t.calls.length;
    t.grantTr('mailbox:4', g.rena).querySelector('button[data-acc-act="remove"]').click();
    await t.idle();
    expect(t.confirms).toEqual(["Remove Rena's access to Shoshana?"]);
    expect(t.calls.length).toBe(n);
    expect(W.grantRow(g.rena)).not.toBe(null);
    t.w.confirm = () => true;
    n = t.calls.length;
    t.grantTr('mailbox:4', g.rena).querySelector('button[data-acc-act="remove"]').click();
    await t.idle();
    expect(t.calls.slice(n)).toEqual([
      { method: 'DELETE', endpoint: `/api/mailboxes/4/grants/${g.rena}`, payload: null },
      { method: 'GET', endpoint: '/api/mailboxes/4/grants', payload: null },
    ]);
    expect(W.grantRow(g.rena)).toBe(null);
    expect(t.grantTr('mailbox:4', g.rena)).toBe(null);
    expect(t.text('.mg-card[data-mg="mailbox:4"] [data-acc-msg]')).toBe('Access removed');
  });

  test('your own Manage: unticking asks first; yes → PATCH, then both sections redraw without the card', async () => {
    const g = box4();
    const t = await boot(SB, { confirmAnswer: false });
    let n = t.calls.length;
    const box = t.flagBox('mailbox:4', g.mine, 'can_manage');
    t.tick(box);
    await t.idle();
    expect(t.confirms).toEqual(["Stop managing Shoshana? You can't give Manage back to yourself — a superuser or another manager would have to."]);
    expect(t.calls.length).toBe(n);
    expect(box.checked).toBe(true);
    t.w.confirm = () => true;
    n = t.calls.length;
    t.tick(t.flagBox('mailbox:4', g.mine, 'can_manage'));
    await t.idle();
    expect(t.since(n)).toEqual(['PATCH /api/mailboxes/4/grants/' + g.mine, 'GET /api/mailboxes', 'GET /api/phone-lines/readable']);
    expect(t.calls[n].payload).toEqual({ can_manage: false });
    expect(t.$('#manageAccessSection').hidden).toBe(true);
    expect(t.$$('.mg-card')).toEqual([]);
    expect(t.maRows('Mailboxes')).toEqual([['Shoshana shoshana@mdbl.com', '✓', '✓', '—']]);
  });

  test('a phone line: the same card over /api/phone-lines/:id/grants — list, add, toggle, remove; the route pins phone_line', async () => {
    W.grant(RENA, 3, { can_read: true, can_send: true, can_manage: true });
    const other = W.grant(SB, 3, { can_read: true });
    const t = await boot(RENA);
    expect(t.$('#manageAccessSection').hidden).toBe(false);
    const key = 'phone_line:3';
    expect(t.words(t.card(key).querySelector('h3'))).toBe('Rena Phone line · (248) 965-5355');
    expect(t.calls.filter((c) => /grants/.test(c.endpoint))).toEqual([{ method: 'GET', endpoint: '/api/phone-lines/3/grants', payload: null }]);
    // add
    t.card(key).querySelector('select[data-acc-user]').value = '1';
    let n = t.calls.length;
    t.card(key).querySelector('button[data-acc-act="add"]').click();
    await t.idle();
    expect(t.calls[n]).toEqual({ method: 'POST', endpoint: '/api/phone-lines/3/grants', payload: { user: 1, can_read: true, can_send: false, can_manage: false } });
    const added = W.T.channel_grants.find((x) => x.user === SS);
    expect(added).toMatchObject({ channel_type: 'phone_line', channel_id: 3, can_read: 1, can_send: 0, can_manage: 0, granted_by: RENA });
    // toggle
    n = t.calls.length;
    t.tick(t.flagBox(key, other, 'can_send'));
    await t.idle();
    expect(t.calls.slice(n)).toEqual([{ method: 'PATCH', endpoint: `/api/phone-lines/3/grants/${other}`, payload: { can_send: true } }]);
    expect(W.grantRow(other)).toMatchObject({ can_read: 1, can_send: 1 });
    // remove
    n = t.calls.length;
    t.grantTr(key, added.id).querySelector('button[data-acc-act="remove"]').click();
    await t.idle();
    expect(t.confirms).toEqual(["Remove Stuart's access to Rena?"]);
    expect(t.calls.slice(n)[0]).toEqual({ method: 'DELETE', endpoint: `/api/phone-lines/3/grants/${added.id}`, payload: null });
    expect(W.grantRow(added.id)).toBe(null);
  });

  test('two managed channels: two cards, mailboxes first; an attorney\'s manage GRANT counts', async () => {
    W.mbGrant(SS, 2, { can_read: true, can_send: true, can_manage: true });
    W.mbGrant(SS, 1, { can_manage: true });
    const t = await boot(SS);
    expect(t.$('#manageAccessSection').hidden).toBe(false);
    expect(t.$$('.mg-card').map((c) => c.dataset.mg)).toEqual(['mailbox:1', 'mailbox:2']);
    expect(t.text('#mgHint')).toBe('2 channels');
    expect(t.calls.filter((c) => /grants/.test(c.endpoint)).map((c) => c.endpoint).sort())
      .toEqual(['/api/mailboxes/1/grants', '/api/mailboxes/2/grants']);
  });
});

describe('Manage access: the cards follow what I manage', () => {
  test('one channel given up, another gained: that card goes, the new one comes in its place, and the one that stays is not drawn again', async () => {
    const mine = W.mbGrant(SB, 1, { can_read: true, can_manage: true });
    W.mbGrant(SB, 4, { can_read: true, can_manage: true });
    const t = await boot(SB);
    const stays = t.card('mailbox:4');
    expect(t.$$('.mg-card').map((c) => c.dataset.mg)).toEqual(['mailbox:1', 'mailbox:4']);
    W.mbGrant(SB, 2, { can_read: true, can_manage: true }); // someone gives them a third
    Object.assign(W.T.mailboxes.find((b) => b.id === 4), { display_name: 'Renamed', active: 0 });
    const n = t.calls.length;
    t.grantTr('mailbox:1', mine).querySelector('[data-acc-act="remove"]').click();
    await t.idle();
    expect(t.confirms).toEqual(['Remove your own access to Billing? You lose Manage on it too.']);
    expect(t.since(n)).toEqual([`DELETE /api/mailboxes/1/grants/${mine}`, 'GET /api/mailboxes', 'GET /api/phone-lines/readable', 'GET /api/mailboxes/2/grants']);
    expect(t.$$('.mg-card').map((c) => c.dataset.mg)).toEqual(['mailbox:4', 'mailbox:2']);
    expect(t.card('mailbox:4')).toBe(stays);
    expect(t.words(stays.querySelector('h3'))).toBe('Renamed inactive Mailbox · shoshana@mdbl.com');
    expect(stays.querySelector('[data-acc-user]').getAttribute('aria-label')).toBe('Person to give access to Renamed');
    expect(t.text('#mgHint')).toBe('2 channels');
  });
});

describe('Manage access: the mailbox password', () => {
  const NEW = 'a-long-enough-password-7';
  /** Shoshana manages box 4, at a host the driver serves, which YisraCase reads with its own login. */
  const hosted = (over = {}) => {
    Object.assign(W.T.mailboxes.find((b) => b.id === 4), { imap_host: 'imap.migadu.com', imap_user: 'yc-shoshana@mdbl.com', ...over });
    W.mbGrant(SB, 4, { can_read: true, can_manage: true });
  };
  const button = (t, key = 'mailbox:4') => t.card(key).querySelector('[data-mg-act="password"]');

  test('offered on a hosted box with its own login; not on one without, at another host, or a phone line', async () => {
    hosted();
    W.mbGrant(SB, 1, { can_read: true, can_manage: true });
    Object.assign(W.T.mailboxes.find((b) => b.id === 1), { imap_host: 'imap.migadu.com' });     // reads as the address itself
    W.mbGrant(SB, 2, { can_read: true, can_manage: true });
    Object.assign(W.T.mailboxes.find((b) => b.id === 2), { imap_user: 'yc@4lsg.com' });          // another host
    W.grant(SB, 3, { can_read: true, can_manage: true });
    const t = await boot(SB);
    expect(t.$$('.mg-card').map((c) => [c.dataset.mg, !!c.querySelector('[data-mg-act="password"]')])).toEqual([
      ['mailbox:1', false], ['mailbox:4', true], ['mailbox:2', false], ['phone_line:3', false],
    ]);
    expect(button(t).textContent).toBe('Change password…');
    expect(button(t).parentElement.outerHTML).not.toMatch(/style=/);
    expect(button(t).parentElement.querySelector('.yc-hint').textContent).toMatch(/mail apps will ask for it; YisraCase is not affected/);
  });

  test('the press opens the one shared dialog for THAT mailbox, and sends its password to its route', async () => {
    hosted();
    let sent;
    const t = await boot(SB, { personal: { passwordAnswer: async (p) => { sent = p; return { status: 'success', message: 'It was changed.' }; } } });
    button(t).click();
    expect(t.text('#yc-mbpw-addr')).toBe('shoshana@mdbl.com');
    expect(t.$('#yc-mbpw-user').value).toBe('shoshana@mdbl.com');
    t.type(t.$('#yc-mbpw-new'), NEW);
    t.type(t.$('#yc-mbpw-again'), NEW);
    const n = t.calls.length;
    t.$('#yc-mbpw-go').click();
    await t.idle();
    expect(t.since(n)).toEqual(['POST /api/mailboxes/4/provider-password']);
    expect(sent).toEqual({ password: NEW });
    expect(t.text('#yc-mbpw-msg')).toBe('It was changed.');
    t.$('#yc-mbpw-close').click();
    expect(t.$('#yc-mbpw')).toBe(null);
    expect(button(t).ownerDocument.activeElement).toBe(button(t));   // focus is back on the card's button
  });
});
