// tests/wf21NoCallerIdSnippet.test.js
//
/**
 * ref/migrations/2026-12-16_wf21_skip_find_contact_without_caller_id.console.js
 * — the EXACT file text, run in a vm whose `apiSend` calls the REAL
 * routes/workflows.js over HTTP, backed by a stateful fake MySQL seeded with
 * wf21's live v1 rows (read 2026-12-16). The insert route's shift + branch
 * remap, ensureDraft's fork, the expected_base preconditions, publish
 * validation and discard all run as shipped; only SQL is faked.
 * Then the published v2 is walked with the real evaluate_condition against
 * the variables of real runs: the three no-caller-ID failures end at the
 * guard; outbound / inbound-matched / inbound-unmatched take today's path.
 *
 * Locks:
 *   - happy path: GO, v2 is exactly guard-at-2 with old step 3's then 4→5,
 *     v1 untouched, the pinned draft fingerprint matched (publish accepted it)
 *   - an existing draft → NO-GO, nothing written
 *   - a drifted find_contact (base changed) → the insert's expected_base 409s,
 *     nothing written, no draft
 *   - a concurrent edit between insert and publish → publish 409s on the
 *     fingerprint, the draft is discarded, v1 still live
 *   - negative control: the script with a wrong guard target → its own draft
 *     check fails, the draft is discarded, v1 still live
 *   - a remap the route reported but the DB did not take → the draft check
 *     catches step 4 still pointing at 4, before any publish
 * Run: npx jest tests/wf21NoCallerIdSnippet.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const express = require('express');

jest.mock('../lib/auth.jwtOrApiKey', () =>
  jest.fn((req, _res, next) => { req.auth = { type: 'jwt', userId: 6, username: 'fred', roles: ['admin', 'staff'] }; next(); }));

const { draftFingerprint } = require('../lib/versionDiff');
const control = require('../lib/internal_functions/control');

const FILE = path.join(__dirname, '..', 'ref', 'migrations', '2026-12-16_wf21_skip_find_contact_without_caller_id.console.js');
const SRC = fs.readFileSync(FILE, 'utf8');

// wf21 v1, as live on 2026-12-16 (SELECT … FROM workflow_steps WHERE workflow_id=21 AND version=1).
const V1 = [
  { id: 190, step_number: 1, type: 'internal_function', label: null, note: null, error_policy: null, config: {
    params: {
      by: 0, to: '{{to}}',
      data: { to: '{{to}}', from: '{{from}}', status: '{{status}}', direction: '{{direction}}', duration_seconds: '{{duration_seconds}}' },
      from: '{{from}}', type: 'call',
      extra: { line: '{{line}}', ended_at: '{{ended_at}}', provider: '{{provider}}', session_id: '{{session_id}}', started_at: '{{started_at}}',
        recording_id: '{{recording_id}}', provider_status: '{{provider_status}}', provider_call_id: '{{provider_call_id}}',
        provider_event_id: '{{provider_event_id}}', telephony_session_id: '{{telephony_session_id}}' },
      link_id: '{{their_number}}', direction: '{{direction}}', link_type: 'phone',
    },
    _comment: 'Always-phone link. Quo transform supplies everything inline (no fetch).',
    function_name: 'phone_log' } },
  { id: 191, step_number: 2, type: 'internal_function', label: null, note: null, error_policy: null, config: {
    params: { phone: '{{their_number}}' },
    set_vars: { contactId: '{{this.output.first.contact_id}}', matchCount: '{{this.output.count}}', isAmbiguous: '{{this.output.is_ambiguous}}' },
    function_name: 'find_contact' } },
  { id: 192, step_number: 3, type: 'internal_function', label: null, note: null, error_policy: null, config: {
    params: { else: null, then: 4, match: 'all', conditions: [
      { value: 'incoming', operator: '==', variable: 'direction' },
      { value: 1, operator: '==', variable: 'matchCount' }] },
    _comment: 'Cancel only on inbound + exact contact match.',
    function_name: 'evaluate_condition' } },
  { id: 193, step_number: 4, type: 'internal_function', label: null, note: null, error_policy: null, config: {
    params: { reason: 'inbound_call', contact_id: '{{contactId}}', template_type: 'no_show' },
    function_name: 'cancel_sequences' } },
];

// ── a stateful fake of the SQL these four routes issue ───────────────────────
// JSON columns are stored as text and handed back parsed, as mysql2 does.
function makeDb(st) {
  const parse = (v) => (v == null ? null : JSON.parse(v));
  const out = (r) => ({ ...r, config: parse(r.config), error_policy: parse(r.error_policy) });
  const ofV = (v) => st.steps.filter((r) => r.version === Number(v)).sort((a, b) => a.step_number - b.step_number);
  const write = (sql) => st.writes.push(sql.trim().split('\n')[0].trim());
  const q = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT id, name, description, active, test_input.* FROM workflows w WHERE id = \?$/.test(s)) {
      return [[{ id: 21, name: 'wf_quo_call', description: '', active: 1, current_version: st.current_version, draft_version: st.draft_version,
        step_count: ofV(st.draft_version ?? st.current_version).length, in_flight_executions: 0 }]];
    }
    if (/^SELECT id, step_number, label, note, type, config, error_policy, created_at, updated_at FROM workflow_steps WHERE workflow_id = \? AND version = \? ORDER BY step_number ASC$/.test(s)) {
      return [ofV(p[1]).map(out)];
    }
    if (/^SELECT COUNT\(\*\) AS n FROM workflow_executions/.test(s)) return [[{ n: 0 }]];
    if (/^SELECT current_version, draft_version FROM workflows WHERE id = \? FOR UPDATE$/.test(s)) {
      return [[{ current_version: st.current_version, draft_version: st.draft_version }]];
    }
    if (/^SELECT COUNT\(\*\) AS n FROM workflow_steps WHERE workflow_id = \? AND version = \?$/.test(s)) return [[{ n: ofV(p[1]).length }]];
    if (/^SELECT type, config, error_policy, label, note FROM workflow_steps WHERE workflow_id = \? AND version = \? AND step_number = \?$/.test(s)) {
      const r = ofV(p[1]).find((x) => x.step_number === Number(p[2]));
      return [r ? [{ type: r.type, config: parse(r.config), error_policy: parse(r.error_policy), label: r.label, note: r.note }] : []];
    }
    if (/^SELECT COALESCE\(MAX\(version\), 0\) AS mx FROM workflow_versions WHERE workflow_id = \?$/.test(s)) {
      return [[{ mx: Math.max(0, ...st.versions.map((v) => v.version)) }]];
    }
    if (/^INSERT INTO workflow_steps \(workflow_id, version, step_number, label, note, type, config, error_policy\) SELECT /.test(s)) {
      write(sql);
      for (const r of ofV(p[2])) st.steps.push({ ...r, id: st.nextId++, version: Number(p[0]) });
      return [{ affectedRows: ofV(p[2]).length }];
    }
    if (/^INSERT INTO workflow_versions /.test(s)) { write(sql); st.versions.push({ version: Number(p[0]) }); return [{ affectedRows: 1 }]; }
    if (/^UPDATE workflows SET draft_version = \?, updated_at = NOW\(\) WHERE id = \?$/.test(s)) { write(sql); st.draft_version = Number(p[0]); return [{ affectedRows: 1 }]; }
    if (/^UPDATE workflow_steps SET step_number = step_number \+ 10000 WHERE/.test(s)) {
      write(sql); for (const r of ofV(p[1])) if (r.step_number >= p[2]) r.step_number += 10000; return [{ affectedRows: 1 }];
    }
    if (/^UPDATE workflow_steps SET step_number = step_number - 10000 \+ 1 WHERE/.test(s)) {
      write(sql); for (const r of ofV(p[1])) if (r.step_number >= p[2]) r.step_number = r.step_number - 10000 + 1; return [{ affectedRows: 1 }];
    }
    if (/^SELECT id, step_number, type, config FROM workflow_steps WHERE workflow_id = \? AND version = \? ORDER BY step_number ASC$/.test(s)) {
      return [ofV(p[1]).map((r) => ({ id: r.id, step_number: r.step_number, type: r.type, config: parse(r.config) }))];
    }
    if (/^UPDATE workflow_steps SET config = \?, updated_at = NOW\(\) WHERE id = \?$/.test(s)) {
      write(sql); if (!st.dropConfigWrites) st.steps.find((r) => r.id === p[1]).config = p[0]; return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO workflow_steps \(workflow_id, version, step_number, label, note, type, config, error_policy\) VALUES/.test(s)) {
      write(sql);
      st.steps.push({ id: st.nextId++, version: Number(p[1]), step_number: Number(p[2]), label: p[3], note: p[4], type: p[5],
        config: p[6], error_policy: p[7] === 'null' ? null : p[7] });
      return [{ affectedRows: 1 }];
    }
    if (/^SELECT \* FROM workflow_steps WHERE workflow_id = \? AND version = \? ORDER BY step_number ASC$/.test(s)) {
      return [ofV(p[1]).map(out)];
    }
    if (/^UPDATE workflow_versions v JOIN workflows w/.test(s)) { write(sql); return [{ affectedRows: 1 }]; }
    if (/^UPDATE workflows SET current_version = \?, draft_version = NULL, updated_at = NOW\(\) WHERE id = \?$/.test(s)) {
      write(sql); st.current_version = Number(p[0]); st.draft_version = null; return [{ affectedRows: 1 }];
    }
    if (/^UPDATE workflow_versions SET retired_at = NOW\(\) WHERE workflow_id = \? AND version = \?$/.test(s)) {
      write(sql); st.versions.find((v) => v.version === Number(p[1])).retired = true; return [{ affectedRows: 1 }];
    }
    if (/^UPDATE workflows SET draft_version = NULL, updated_at = NOW\(\) WHERE id = \?$/.test(s)) { write(sql); st.draft_version = null; return [{ affectedRows: 1 }]; }
    throw new Error(`unscripted query: ${s}`);
  };
  return { query: q, withTransaction: async (fn) => fn({ query: q }) };
}

function seed(over = {}) {
  return {
    current_version: 1, draft_version: null, versions: [{ version: 1 }], nextId: 1000, writes: [],
    steps: V1.map((r) => ({ ...r, version: 1, config: JSON.stringify(r.config), error_policy: null })),
    ...over,
  };
}

/** Run the snippet text against the real router; `hook(method, url, st)` runs after each API call. */
async function run(st, { src = SRC, hook = null } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = makeDb(st); next(); });
  app.use(require('../routes/workflows.js'));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const port = server.address().port;
  const calls = [];
  const apiSend = (url, method = 'GET', payload = null) => new Promise((resolve, reject) => {
    const data = payload == null ? null : JSON.stringify(payload);
    const req = http.request({ port, path: url, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        const body = buf ? JSON.parse(buf) : null;
        calls.push(`${method} ${url} ${res.statusCode}`);
        if (hook) hook(method, url, st);
        if (res.statusCode >= 400) {   // the shell's apiSend: throw an ApiError carrying status + body
          const e = new Error((body && (body.message || body.error)) || `HTTP ${res.statusCode}`);
          e.name = 'ApiError'; e.status = res.statusCode; e.body = body; reject(e);
        } else resolve(body);
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
  const lines = [];
  const ctx = { apiSend, JSON, Number, String, Array, Error, console: { log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) } };
  vm.createContext(ctx);
  let threw = null;
  try {
    await vm.runInContext(`(async () => { ${src.replace(/^await \(async/m, 'return await (async')} })()`, ctx);
  } catch (e) { threw = e; }
  server.close();
  return { lines, calls, threw };
}

const stepsOf = (st, v) => st.steps.filter((r) => r.version === v).sort((a, b) => a.step_number - b.step_number)
  .map((r) => ({ ...r, config: JSON.parse(r.config) }));

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('happy path: GO; v2 = guard at 2, old step 3 then 4→5; v1 untouched; the pinned fingerprint is the real draft', async () => {
  const st = seed();
  const r = await run(st);
  expect(r.threw).toBeNull();
  expect(r.lines.at(-1)).toBe('GO — wf21 v1 → v2 published (5 steps; no-caller-ID calls end after logging).');
  expect(st).toMatchObject({ current_version: 2, draft_version: null });

  const v2 = stepsOf(st, 2);
  expect(v2.map((s) => s.config.function_name)).toEqual(['phone_log', 'evaluate_condition', 'find_contact', 'evaluate_condition', 'cancel_sequences']);
  expect(v2[1]).toMatchObject({ label: 'Caller ID present?', error_policy: null });
  expect(v2[1].config.params).toEqual({ variable: 'their_number', operator: 'is_not_empty', then: 3, else: null });
  expect(v2[3].config.params).toMatchObject({ then: 5, else: null });
  expect(v2[2].config).toEqual(V1[1].config);   // find_contact, byte-for-byte
  expect(v2[0].config).toEqual(V1[0].config);
  expect(v2[4].config).toEqual(V1[3].config);
  expect(stepsOf(st, 1).map((s) => s.config)).toEqual(V1.map((s) => s.config)); // v1 untouched
  expect(SRC).toContain(draftFingerprint(st.steps.filter((x) => x.version === 2)));
});

describe('the published v2, walked with the real evaluate_condition over real runs\' variables', () => {
  const walk = async (vars, v2) => {
    const path = [1];
    const g = await control.evaluate_condition({ ...v2[1].config.params, _variables: vars });
    if (g.next_step == null) return [...path, 2, 'end'];
    path.push(2, g.next_step);                              // → 3 find_contact
    const c = await control.evaluate_condition({ ...v2[3].config.params, _variables: vars });
    return c.next_step == null ? [...path, 4, 'end'] : [...path, 4, c.next_step];
  };
  let v2;
  beforeAll(async () => {
    const spies = ['log', 'warn', 'error'].map((k) => jest.spyOn(console, k).mockImplementation(() => {}));
    const st = seed(); await run(st); v2 = stepsOf(st, 2);
    spies.forEach((sp) => sp.mockRestore());
  });

  test.each([
    ['exec 21151, 2026-12-14 missed call, no caller ID', { their_number: '', direction: 'incoming' }, [1, 2, 'end']],
    ['exec 20787, 2026-12-10 missed call, no caller ID', { their_number: '', direction: 'incoming' }, [1, 2, 'end']],
    ['their_number absent altogether', { direction: 'incoming' }, [1, 2, 'end']],
    ['exec 19982, outbound', { their_number: '3132682637', direction: 'outgoing', matchCount: '1' }, [1, 2, 3, 4, 'end']],
    ['exec 20789, inbound, one match → cancel_sequences', { their_number: '3137393784', direction: 'incoming', matchCount: '1' }, [1, 2, 3, 4, 5]],
    ['exec 21347, inbound, no match', { their_number: '2488458528', direction: 'incoming', matchCount: '0' }, [1, 2, 3, 4, 'end']],
  ])('%s', async (_name, vars, want) => {
    expect(await walk(vars, v2)).toEqual(want);
  });
});

test('an existing draft → NO-GO before any write', async () => {
  const st = seed({ draft_version: 2, versions: [{ version: 1 }, { version: 2 }] });
  st.steps.push(...st.steps.map((r) => ({ ...r, id: r.id + 500, version: 2 })));
  const r = await run(st);
  expect(r.lines.at(-1)).toBe('NO-GO — wf21 already has an unpublished draft (v2) — inspect/discard it first');
  expect(st.writes).toEqual([]);
  expect(st).toMatchObject({ current_version: 1, draft_version: 2 });
});

test('a drifted find_contact (base changed since review) → the insert 409s on its fingerprint; nothing written, no draft', async () => {
  const st = seed();
  const fc = st.steps.find((r) => r.id === 191);
  fc.config = JSON.stringify({ ...JSON.parse(fc.config), params: { phone: '{{from}}' } });
  const r = await run(st);
  expect(r.lines.at(-1)).toMatch(/^NO-GO — insert refused, nothing written: .*"changed":"step_fingerprint"/);
  expect(st.writes).toEqual([]);
  expect(st).toMatchObject({ current_version: 1, draft_version: null });
});

test('a concurrent edit between insert and publish → publish 409s on the draft fingerprint; draft discarded, v1 live', async () => {
  const st = seed();
  let edited = false;
  const hook = (method, url, s) => {
    // right after the script's draft re-read, someone edits step 5's note
    if (!edited && method === 'GET' && s.draft_version != null) {
      edited = true;
      s.steps.find((x) => x.version === s.draft_version && x.step_number === 5).note = 'edited by someone else';
    }
  };
  const r = await run(st, { hook });
  expect(edited).toBe(true);
  expect(r.lines.at(-1)).toMatch(/^NO-GO — publish refused: .*"changed":"draft_fingerprint".* — draft discarded, v1 still live$/);
  expect(st).toMatchObject({ current_version: 1, draft_version: null });
  expect(st.versions.find((v) => v.version === 2)).toMatchObject({ retired: true });
});

test('negative control: a wrong guard target fails the script\'s own draft check; draft discarded, v1 live', async () => {
  const bad = SRC.replace("operator: 'is_not_empty', then: 3,", "operator: 'is_not_empty', then: 4,");
  expect(bad).not.toBe(SRC);
  const st = seed();
  const r = await run(st, { src: bad });
  expect(r.lines.at(-1)).toMatch(/^NO-GO — draft check failed: step 2 guard: .* — draft discarded, v1 still live$/);
  expect(st).toMatchObject({ current_version: 1, draft_version: null });
  expect(r.calls).not.toContain(expect.stringMatching(/publish/));
});

test('a remap the route reported but that did not land (step 4 still then 4) → draft check fails before publish; discarded', async () => {
  const st = seed({ dropConfigWrites: true });
  const r = await run(st);
  expect(r.lines.at(-1)).toMatch(/^NO-GO — draft check failed: step 4 should be then 5 \/ else end: .* — draft discarded, v1 still live$/);
  expect(r.calls).not.toContain(expect.stringMatching(/publish/));
  expect(st).toMatchObject({ current_version: 1, draft_version: null });
});
