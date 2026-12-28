// tests/aiUserA2a.actors.test.js
//
// AI user A2a: WHO IS ACTING. taskService.createTask lets a hidden AI user be
// the sender of a task only when the caller says that user is the one acting
// (`actor`). So the actor must be the signed-in person, a key's creator or a
// connection's user, and never a value a request body, a step config or an
// API key can set. This file holds every place an actor comes from.
//
//   1. THE INVENTORY. Every createTask( call under routes/, services/ and
//      lib/ is found by sweep and held to one entry: what it passes as `from`
//      and as `actor`, as written. A call added, a sender or an actor changed
//      or dropped, fails here until its author says what it now passes. The
//      lines that define the two route-level actors are pinned beside it.
//      Limit: it reads the call's own text, to the first line that closes the
//      argument; a caller that builds the argument elsewhere and passes a
//      variable shows as (variable) and is held by its entry's wording.
//   2. THE EVENT ROUTES (routes/api.events.js, the real route and the real
//      gate; the event service's two entry points are spied): a reminder's
//      actor is the token's user for a person and null for an API key,
//      whatever the body carries, on create, batch and change.
//   3. THE EVENT SERVICE with the REAL task service on a stand-in database:
//      spawnReminderTask, createEvent and updateEvent make a reminder FROM a
//      hidden AI user only when handed that user as the reminder's actor; the
//      acting user alone (which create_event / update_event and an API key's
//      body can set) does not; the internal functions pass no actor.
//
// Users (none is real): 5 and 6 people, 20 an AI user that is hidden.
// Only `//` comments in this file.
//
// Run: npx jest --runTestsByPath tests/aiUserA2a.actors.test.js
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'ai-user-a2a-actors-test-secret';
process.env.INTERNAL_API_KEY = 'made-up-not-a-key';   // the internal API key of this test process only
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || require('crypto').randomBytes(32).toString('base64');

jest.mock('../services/gcalService', () => ({ createEvent: jest.fn(), updateEvent: jest.fn(), deleteEvent: jest.fn() }));
jest.mock('../services/logService', () => ({ createLogEntry: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn().mockResolvedValue({ ok: true }) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn().mockResolvedValue({ ok: true }) }));
jest.mock('../services/settingsService', () => ({ getSetting: jest.fn().mockResolvedValue('automations@example.test') }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// ─────────────────────────────────────────────────────────────────────────────
// 1. The inventory
// ─────────────────────────────────────────────────────────────────────────────

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out); else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}
// The value written after `key:` in a call's text, to the next comma or line end at depth 0; `key,` alone is shorthand.
function passed(call, key) {
  const m = new RegExp(`(?:^|[{,\\s])${key}\\s*:\\s*`).exec(call);
  if (!m) return new RegExp(`(?:^|[{,\\s])${key}\\s*,`).test(call) ? key : null;
  let depth = 0; let out = '';
  for (const ch of call.slice(m.index + m[0].length)) {
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) { if (depth === 0) break; depth--; }
    if ((ch === ',' || ch === '\n') && depth === 0) break;
    out += ch;
  }
  return out.replace(/\s*\/\/.*$/, '').trim();
}
function callsIn(file) {
  const text = src(file); const out = [];
  const re = /\bcreateTask\(\s*(?:db|h|conn|req\.db|ctx\.db)\s*,\s*\{/g;
  let m;
  while ((m = re.exec(text))) {
    let depth = 0; let end = -1;
    for (let i = m.index + m[0].length - 1; i < text.length; i++) {
      if (text[i] === '{') depth++;
      if (text[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    const call = text.slice(m.index + m[0].length, end);
    out.push([passed(call, 'from'), passed(call, 'actor')]);
  }
  return out;
}

// file: one [from, actor] per call, in file order. actor null = the call names none: nobody is acting.
const AUTOMATION = ['0', null];
const CALLS = {
  'lib/internal_functions/decisions.js': [AUTOMATION],
  'lib/internal_functions/tasks.js': [['assigned_by', null]],
  'lib/internal_functions/trustee.js': [AUTOMATION],
  'routes/api.keyTasks.js': [['actor(req)', 'actor(req)']],
  'routes/api.tasks.js': [['req.auth?.userId || req.body.from', 'req.auth?.userId']],
  'services/apptService.js': [['actingUserId', null]],
  'services/esignAlertService.js': [AUTOMATION],
  'services/eventService.js': [['actingUserId || 0', 'actor']],
  'services/filePlacementService.js': [AUTOMATION],
  'services/followupActionService.js': [['a.userId', 'a.userId']],
  'services/followupFlagService.js': [['me', 'me'], ['me', 'me']],
  'services/intakeService.js': [AUTOMATION],
  'services/mailEventService.js': [AUTOMATION],
  'services/mcp/actTools.js': [['c.userId', 'c.userId']],
  'services/phoneConsentService.js': [AUTOMATION, AUTOMATION, AUTOMATION],
  'services/portalCallbackService.js': [AUTOMATION],
  'services/unsubService.js': [AUTOMATION],
  'services/uploadTargetService.js': [AUTOMATION],
};

describe('every createTask call: what it passes as sender and as actor', () => {
  const FILES = ['routes', 'services', 'lib'].flatMap((d) => walk(d)).filter((f) => f !== 'services/taskService.js').sort();
  const FOUND = {};
  for (const f of FILES) { const c = callsIn(f); if (c.length) FOUND[f] = c; }

  test('the sweep reads the call text it is meant to', () => {
    expect(passed(' from: 0,   // automations user\n to: x,', 'from')).toBe('0');
    expect(passed(' from: a.userId, actor: a.userId, to: Number(u.user), title', 'actor')).toBe('a.userId');
    expect(passed('\n from: f(a, b) || c,\n actor,\n to,', 'from')).toBe('f(a, b) || c');
    expect(passed('\n from: 1,\n actor,\n to,', 'actor')).toBe('actor');
    expect(passed(' from: 1, to: 2, title', 'actor')).toBeNull();
    expect(passed(' from: 1, actor: req.auth?.userId || req.body.from, to: 2', 'actor')).toBe('req.auth?.userId || req.body.from');
    expect(passed(' reminder_actor: 5, factor: 2, to: 2', 'actor')).toBeNull();
  });

  test('no call is made with a handle the sweep does not know', () => {
    const all = FILES.reduce((n, f) => n + (src(f).match(/\b(?:taskService|tasks\(\))\.createTask\(|(?<![.\w])createTask\(/g) || []).length, 0);
    const defs = FILES.reduce((n, f) => n + (src(f).match(/function createTask\(/g) || []).length, 0);
    expect(all - defs).toBe(Object.values(FOUND).reduce((n, c) => n + c.length, 0));
  });

  test('each call passes what its entry says, and no call is without an entry', () => {
    expect(FOUND).toEqual(CALLS);
  });

  test('an actor is passed only where a signed-in user, a key or a connection is known; none of them is read from a request body', () => {
    const actors = [...new Set(Object.values(FOUND).flat().map(([, a]) => a).filter(Boolean))].sort();
    expect(actors).toEqual(['a.userId', 'actor', 'actor(req)', 'c.userId', 'me', 'req.auth?.userId']);
    expect(actors.filter((a) => /body|params|query|input|config/.test(a))).toEqual([]);
  });

  test('where each of those values comes from', () => {
    // a session key's creator
    expect(src('routes/api.keyTasks.js')).toContain('const actor = (req) => req.auth.createdBy ?? 0;');
    // the key route spreads its own checked fields after the two, and that object holds neither
    const key = src('routes/api.keyTasks.js');
    const input = key.slice(key.indexOf('    input = {'), key.indexOf('};', key.indexOf('    input = {')));
    expect(input.length).toBeGreaterThan(100);
    expect(/\b(from|actor)\b\s*:/.test(input)).toBe(false);
    // a connection's user; its own checked fields are spread after, and hold neither
    const act = src('services/mcp/actTools.js');
    const made = act.slice(act.lastIndexOf('const input = {', act.indexOf('{ from: c.userId, actor: c.userId, ...input,')), act.indexOf('{ from: c.userId, actor: c.userId, ...input,'));
    expect(act.slice(act.lastIndexOf('const c = callerOf(ctx);', act.indexOf('{ from: c.userId, actor: c.userId, ...input,')), act.indexOf('{ from: c.userId, actor: c.userId, ...input,')).length).toBeLessThan(900);
    expect(/\b(from|actor)\b\s*:/.test(made.slice(made.indexOf('const input = {')))).toBe(false);
    // the follow-up pages: the signed-in user
    expect(src('services/followupFlagService.js')).toMatch(/const me = [^;\n]*\buserId\b/);
    // the reminder: spawnReminderTask's own fifth argument, never the acting user
    expect(src('services/eventService.js')).toContain('async function spawnReminderTask(db, event, reminder, actingUserId = 0, actor = null) {');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2 and 3. Events
// ─────────────────────────────────────────────────────────────────────────────

const eventService = require('../services/eventService');
const calendarTypeService = require('../services/calendarTypeService');
beforeAll(() => calendarTypeService._primeCache(require('./fixtures/calendar_item_types.seed.json')));
afterAll(() => calendarTypeService.invalidate());

const KIND = { 5: [1, 0], 6: [1, 0], 20: [2, 0] };
const FROM = 'That user cannot be the sender of a task.';
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

describe('routes/api.events.js: a reminder\'s actor is the signed-in person, never the body\'s', () => {
  let server; let base; let made; let changed;
  const app = express();
  app.use(express.json());
  app.use((r, _res, next) => { r.db = { query: async () => [[], []] }; next(); });
  app.use(require('../routes/api.events'));
  beforeAll(async () => {
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => {
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    made = []; changed = [];
    jest.spyOn(eventService, 'createEvent').mockImplementation(async (_db, a) => { made.push(a); return { event_id: 70, event: { event_id: 70 } }; });
    jest.spyOn(eventService, 'updateEvent').mockImplementation(async (_db, id, fields, acting, opts) => { changed.push([id, fields, acting, opts]); return { event: { event_id: id } }; });
  });
  afterEach(() => jest.restoreAllMocks());

  const token = (sub) => jwt.sign({ sub, username: 'made.up', user_type: sub === 20 ? 2 : 1, user_auth: 'authorized', aud: 'staff', roles: ['staff'], ver: parseInt(process.env.JWT_VERSION || 1) }, process.env.JWT_SECRET);
  const send = async (headers, method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return r.status;
  };
  const PERSON = { Authorization: `Bearer ${token(6)}` };
  const HIDDEN = { Authorization: `Bearer ${token(20)}` };
  const KEY = { 'x-api-key': process.env.INTERNAL_API_KEY };
  const BODY = { event_title: 'Made-up event', event_date: '2031-01-06', acting_user_id: 20, reminder_actor: 20, reminderActor: 20, actor: 20, reminder: { to: 5 } };

  test('create: the token\'s user for a person; null for an API key, which may name any acting user in its body', async () => {
    expect(await send(PERSON, 'POST', '/api/events', BODY)).toBe(200);
    expect(await send(HIDDEN, 'POST', '/api/events', BODY)).toBe(200);
    expect(await send(KEY, 'POST', '/api/events', BODY)).toBe(200);
    expect(made.map((a) => [a.acting_user_id, a.reminder_actor])).toEqual([[6, 6], [20, 20], [20, null]]);
  });

  test('batch: the same, for every item, whether the item or the top of the body carries the value', async () => {
    const body = { acting_user_id: 20, reminder_actor: 20, events: [BODY, { event_title: 'Another made-up event', event_date: '2031-01-07', reminder: { to: 5 } }] };
    expect(await send(PERSON, 'POST', '/api/events/batch', body)).toBe(200);
    expect(await send(KEY, 'POST', '/api/events/batch', body)).toBe(200);
    expect(made.map((a) => [a.acting_user_id, a.reminder_actor])).toEqual([[6, 6], [6, 6], [20, null], [20, null]]);
  });

  test('change: the token\'s user for a person; null for an API key; with a reminder in the body and without', async () => {
    expect(await send(HIDDEN, 'PATCH', '/api/events/70', { reminder: { to: 5 } })).toBe(200);
    expect(await send(PERSON, 'PATCH', '/api/events/70', { event_title: 'Other words' })).toBe(200);
    expect(await send(KEY, 'PATCH', '/api/events/70', { reminder: { to: 5 }, acting_user_id: 20, reminderActor: 20, reminder_actor: 20 })).toBe(200);
    expect(await send(PERSON, 'PATCH', '/api/events/70', { reminder: { to: 5 }, acting_user_id: 20, reminderActor: 20 })).toBe(200);
    expect(changed.map(([, , acting, opts]) => [acting, opts])).toEqual([[20, { reminder: { to: 5 }, reminderActor: 20 }], [6, { reminderActor: 6 }], [0, { reminder: { to: 5 }, reminderActor: null }], [6, { reminder: { to: 5 }, reminderActor: 6 }]]);
  });
});

describe('the event service, with the real task service: who a reminder is from', () => {
  let inserts; let unrouted;
  function makeDb() {
    inserts = []; unrouted = [];
    const row = { event_id: 70, event_title: 'Made-up event', event_date: '2031-01-06', event_time: null, event_all_day: 1, event_status: 'Scheduled', event_type: 'Deadline', type_key: null, event_link_type: null, event_link_id: null };
    const query = jest.fn(async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/^SELECT user, user_type, ai_as_staff FROM users WHERE user IN/.test(s)) return [params.filter((id) => KIND[id]).map((id) => ({ user: id, user_type: KIND[id][0], ai_as_staff: KIND[id][1] })), []];
      if (/^INSERT INTO tasks/.test(s)) { inserts.push([params[0], params[1]]); return [{ insertId: 900 + inserts.length }, []]; }
      if (/^INSERT INTO events/.test(s)) return [{ insertId: 70, affectedRows: 1 }, []];
      if (/^(INSERT|UPDATE|DELETE)\b/.test(s)) return [{ insertId: 1, affectedRows: 1 }, []];
      if (/FROM tasks t/.test(s)) return [[{ task_id: 901, task_status: 'Pending', task_title: 'x', task_desc: '', task_due: null, task_start: null, task_date: new Date(0), task_notification: 0, task_source: null, task_action_token: 'made-up-token', from_id: 0, from_name: 'Automation', to_id: 5, to_name: 'Made Up Five', task_link_type: 'event', task_link_id: '70', contact_id: null, contact_name: null, case_id: null, case_number: null, case_number_full: null }], []];
      if (/FROM events\b/.test(s)) return [[{ ...row }], []];
      if (/^SELECT email, phone, allow_sms, task_email_mode FROM users/.test(s)) return [[{ email: null, phone: null, allow_sms: 0, task_email_mode: null }], []];
      if (/^SELECT/.test(s)) { unrouted.push(s.slice(0, 80)); return [[], []]; }
      unrouted.push(s.slice(0, 80));
      return [[], []];
    });
    const db = { query };
    db.execute = query;
    db.withTransaction = (fn) => fn(db);
    return db;
  }
  beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
  afterEach(async () => { await flush(); jest.restoreAllMocks(); });
  const refusal = async (promise) => { try { await promise; return null; } catch (e) { return e.message; } };
  const EVT = { event_id: 70, event_title: 'Made-up event' };

  test('spawnReminderTask: an acting user that is a hidden AI user is refused as sender; handed over as the actor too, it is the sender', async () => {
    const db = makeDb();
    expect(await refusal(eventService.spawnReminderTask(db, EVT, { to: 5 }, 20))).toBe(FROM);
    expect(await refusal(eventService.spawnReminderTask(db, EVT, { to: 5 }, 20, null))).toBe(FROM);
    expect(await refusal(eventService.spawnReminderTask(db, EVT, { to: 5 }, 20, 6))).toBe(FROM);
    expect(inserts).toEqual([]);
    expect(await eventService.spawnReminderTask(db, EVT, { to: 5 }, 20, 20)).toBe(901);
    expect(await eventService.spawnReminderTask(db, EVT, { to: 5 }, 6)).toBe(902);
    expect(await eventService.spawnReminderTask(db, EVT, { to: 5 }, 0)).toBe(903);
    expect(await eventService.spawnReminderTask(db, EVT, { to: 5 })).toBe(904);
    expect(inserts).toEqual([[20, 5], [6, 5], [0, 5], [0, 5]]);
  });

  test('createEvent: acting_user_id alone never makes a reminder from a hidden AI user; reminder_actor does', async () => {
    const db = makeDb();
    const base = { event_title: 'Made-up event', event_date: '2031-01-06', skip_gcal: true, reminder: { to: 5 } };
    await eventService.createEvent(db, { ...base, acting_user_id: 20 });
    await flush(20);
    expect(inserts).toEqual([]);
    await eventService.createEvent(db, { ...base, acting_user_id: 20, reminder_actor: 6 });
    await flush(20);
    expect(inserts).toEqual([]);
    await eventService.createEvent(db, { ...base, acting_user_id: 20, reminder_actor: 20 });
    await flush(20);
    expect(inserts).toEqual([[20, 5]]);
    await eventService.createEvent(db, { ...base, acting_user_id: 0 });
    await eventService.createEvent(db, { ...base, acting_user_id: 6 });
    await flush(20);
    expect(inserts).toEqual([[20, 5], [0, 5], [6, 5]]);
  });

  test('updateEvent: the same, through its options', async () => {
    const db = makeDb();
    await eventService.updateEvent(db, 70, {}, 20, { reminder: { to: 5 } });
    await eventService.updateEvent(db, 70, {}, 20, { reminder: { to: 5 }, reminderActor: 6 });
    expect(inserts).toEqual([]);
    await eventService.updateEvent(db, 70, {}, 20, { reminder: { to: 5 }, reminderActor: 20 });
    await eventService.updateEvent(db, 70, {}, 6, { reminder: { to: 5 } });
    expect(inserts).toEqual([[20, 5], [6, 5]]);
  });

  test('create_event and update_event, as a workflow step calls them: no actor is handed on, whatever the step holds', async () => {
    const fns = require('../lib/internal_functions');
    const db = makeDb();
    await fns.create_event({ event_title: 'Made-up event', event_date: '2031-01-06', acting_user_id: 20, reminder_actor: 20, actor: 20, skip_gcal: true, dedupe: false, reminder: { to: 5 } }, db);
    await flush(20);
    await fns.update_event({ event_id: 70, acting_user_id: 20, reminder_actor: 20, reminderActor: 20, actor: 20, reminder: { to: 5 } }, db);
    await flush(20);
    expect(inserts).toEqual([]);
    // the automations user, which every live step names, makes its reminder
    await fns.create_event({ event_title: 'Made-up event', event_date: '2031-01-06', acting_user_id: 0, skip_gcal: true, dedupe: false, reminder: { to: 5 } }, db);
    await flush(20);
    await fns.update_event({ event_id: 70, acting_user_id: 0, reminder: { to: 5 } }, db);
    await flush(20);
    expect(inserts).toEqual([[0, 5], [0, 5]]);
  });
});
