/**
 * tests/sequenceEngine.unresolvedAlert.test.js
 *
 * A sequence step that runs with a literal {{...}} left in its config still
 * runs, and records one 'unresolved_placeholder' alert (2026-12-22: two staff
 * reminders went out with {{trigger_data.docket_full}} in the subject).
 *
 * HARNESS: the real engine and resolver over an in-memory fake; unrecognized
 * SQL THROWS. Mocked: the action, the Cloud Tasks doorbell, the alert recorder.
 *
 *   npx jest tests/sequenceEngine.unresolvedAlert.test.js
 */

jest.mock('../lib/job_executor', () => ({
  executeJob: jest.fn(async () => ({ sent: true })),
}));
jest.mock('../lib/taskQueue', () => ({
  ...jest.requireActual('../lib/taskQueue'),
  enqueueJobDispatch: jest.fn(async () => true),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const { executeJob } = require('../lib/job_executor');
const { alert }       = require('../lib/alerting');
const { executeStep } = require('../lib/sequenceEngine');

function makeEngineDb({ triggerData, stepConfig, totalSteps = 1 }) {
  const state = {
    enrollments: [{
      id: 7, template_id: 30, template_version: 3, status: 'active',
      contact_id: 55, current_step: 1, total_steps: totalSteps,
      trigger_data: JSON.stringify(triggerData),
      template_condition: null, _tv_version: 3,
      template_name: 'Casey fix', template_type: 'casey_fix',
    }],
    steps: [{
      id: 1000, template_id: 30, version: 3, step_number: 1,
      action_type: 'internal_function',
      timing: JSON.stringify({ type: 'immediate' }),
      action_config: JSON.stringify(stepConfig),
      condition: null, fire_guard: null, error_policy: null,
    }],
    logs: [], sql: [],
  };
  const enr = (id) => state.enrollments.find(e => e.id === id);

  const handlers = [
    [/^SELECT e\.\*, tv\.template_condition AS template_condition, tv\.version AS _tv_version, t\.name AS template_name, t\.type AS template_type FROM sequence_enrollments e JOIN sequence_templates t ON t\.id = e\.template_id LEFT JOIN sequence_template_versions tv ON tv\.template_id = e\.template_id AND tv\.version = e\.template_version WHERE e\.id = \?$/,
      ([id]) => { const e = enr(id); return [e ? [{ ...e }] : []]; }],
    [/^SELECT \* FROM sequence_steps WHERE template_id = \? AND version = \? AND step_number = \?$/,
      ([tid, ver, n]) => [state.steps
        .filter(s => s.template_id === tid && s.version === ver && s.step_number === n)
        .map(s => ({ ...s }))]],
    [/^SELECT scheduled_time FROM scheduled_jobs WHERE sequence_enrollment_id = \? AND JSON_UNQUOTE\(JSON_EXTRACT\(data, '\$\.stepNumber'\)\) = \? ORDER BY id DESC LIMIT 1$/,
      () => [[]]],
    [/^INSERT INTO sequence_step_log \(enrollment_id, step_id, step_number, status, skip_reason, action_config_resolved, output_data, error_message, duration_ms, scheduled_at, executed_at\) VALUES \(\?, \?, \?, \?, \?, \?, \?, \?, \?, \?, NOW\(\)\)$/,
      ([enrollment_id, step_id, step_number, status, skip_reason, cfg, out, error_message]) => {
        const id = 100 + state.logs.length;
        state.logs.push({ id, enrollment_id, step_number, status, skip_reason, action_config_resolved: cfg, error_message });
        return [{ insertId: id }];
      }],
    [/^UPDATE sequence_enrollments SET current_step = \?, updated_at = NOW\(\) WHERE id = \?$/,
      ([step, id]) => { enr(id).current_step = step; return [{ affectedRows: 1 }]; }],
    [/^UPDATE sequence_enrollments SET status = 'completed', current_step = \?, completed_at = NOW\(\), updated_at = NOW\(\) WHERE id = \?$/,
      ([step, id]) => { Object.assign(enr(id), { status: 'completed', current_step: step }); return [{ affectedRows: 1 }]; }],
  ];

  return {
    state,
    query: async (sql, params = []) => {
      const flat = sql.replace(/\s+/g, ' ').trim();
      state.sql.push(flat);
      for (const [re, fn] of handlers) if (re.test(flat)) return fn(params);
      throw new Error(`unresolvedAlert harness: unrecognized SQL — ${flat}`);
    },
  };
}

const email = (subject) => ({ function_name: 'send_email', params: { to: 'a@b.test', subject } });
const run = async (triggerData, subject) => {
  const db = makeEngineDb({ triggerData, stepConfig: email(subject) });
  return { db, result: await executeStep(db, 7, 1000, 1) };
};

beforeEach(() => { executeJob.mockReset(); executeJob.mockResolvedValue({ sent: true }); alert.mockClear(); });

test('a blank value: the step still sends, and one error alert names the placeholder', async () => {
  const { db, result } = await run(
    { docket_full: '', client_name: 'Private Person' },
    '{{trigger_data.docket_full}} ({{trigger_data.client_name}}) {{trigger_data.docket_full}}');
  expect(result.status).toBe('sent');
  expect(executeJob).toHaveBeenCalledTimes(1);
  expect(db.state.logs.map(l => l.status)).toEqual(['sent']);
  expect(db.state.enrollments[0].status).toBe('completed');
  expect(alert).toHaveBeenCalledTimes(1);
  const a = alert.mock.calls[0][1];
  expect(a).toMatchObject({
    source: 'sequence', kind: 'unresolved_placeholder', severity: 'error',
    group_key: 'seq_unresolved:30:1', ref_table: 'sequence_enrollments', ref_id: 7,
  });
  expect(a.context.unresolved).toEqual(['{{trigger_data.docket_full}}']);
  expect(a.message).toContain('{{trigger_data.docket_full}}');
  expect(JSON.stringify(a)).not.toContain('Private Person');
});

test('everything filled in, or filled by |default: — no alert', async () => {
  await run({ docket_full: '26-1-x' }, '{{trigger_data.docket_full}}');
  await run({ docket_full: '' }, '{{trigger_data.docket_full|default:no docket}}');
  expect(executeJob).toHaveBeenCalledTimes(2);
  expect(alert).not.toHaveBeenCalled();
});

test('resolution throws: the config runs raw, and that alerts too', async () => {
  // The harness throws on the resolver's contacts query.
  const { result } = await run({}, '{{contacts.contact_name}}');
  expect(result.status).toBe('sent');
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0][1].message).toMatch(/None of its placeholders were filled in\. Error: /);
});

test('the action fails: no second alert — the error sweep already pages it', async () => {
  executeJob.mockRejectedValue(new Error('smtp down'));
  const { result } = await run({ docket_full: '' }, '{{trigger_data.docket_full}}');
  expect(result.status).toBe('failed');
  expect(alert).not.toHaveBeenCalled();
});
