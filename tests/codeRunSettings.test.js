/**
 * tests/codeRunSettings.test.js
 *
 * The settings a sealed code run may not change (lib/codeRunSettings.js): the two lists, the spelling a key is
 * judged in, and the registry walked against them. The routes that ask refused() are driven in
 * tests/appSettingsCodeRun.test.js.
 */
'use strict';

const S = require('../lib/codeRunSettings');
const reg = require('../lib/settingsRegistry');

describe('the settings a sealed run may not change', () => {
  test('the lists, word for word: one more or one fewer is a change here too', () => {
    expect(S.PREFIXES).toEqual(['mcp_', 'casey_', 'front_door_', 'custom_code_', 'alert_']);
    expect(S.KEYS).toEqual(['email_it', 'email_domains', 'assistant_ai_monthly_cap_cents', 'operator_access', 'sms_staff_from', 'app_url']);
    expect(Object.isFrozen(S.PREFIXES) && Object.isFrozen(S.KEYS)).toBe(true);
    expect(S.MESSAGE).toBe('Code that is running cannot change this setting.');
    // every listed key is a real setting, and every prefix names at least one
    for (const k of S.KEYS) expect([k, reg.isRegistered(k)]).toEqual([k, true]);
    for (const p of S.PREFIXES) expect([p, Object.keys(reg.SETTINGS).some((k) => k.startsWith(p))]).toEqual([p, true]);
  });

  test('every registered key with a listed prefix is refused, and every listed key', () => {
    const byPrefix = Object.keys(reg.SETTINGS).filter((k) => S.PREFIXES.some((p) => k.startsWith(p)));
    expect(byPrefix.length).toBeGreaterThanOrEqual(40);
    for (const k of [...byPrefix, ...S.KEYS]) expect([k, S.refused(k)]).toEqual([k, true]);
    // the ones a person can change in the app today (edit 'ui'), by name: these are what the list is for
    for (const k of ['custom_code_child_process', 'casey_snippet_review', 'casey_web_lookup', 'casey_web_lookup_blocked_patterns',
      'casey_web_lookup_blocked_domains', 'casey_v2_model', 'alert_recipients', 'alert_email_min_severity', 'alert_cooldown_hours',
      'alert_critical_sms_to', 'alert_from_email', 'email_it', 'email_domains', 'sms_staff_from']) {
      expect([k, reg.editOf(reg.get(k)), S.refused(k)]).toEqual([k, 'ui', true]);
    }
    for (const k of ['mcp_snippets_enabled', 'mcp_oauth_enabled', 'mcp_email_from', 'mcp_email_extra_recipients', 'front_door_mode', 'front_door_secret']) {
      expect([k, S.refused(k)]).toEqual([k, true]);
    }
  });

  test('exactly the listed keys and prefixes: every other registered key is open to a run', () => {
    const refused = Object.keys(reg.SETTINGS).filter((k) => S.refused(k));
    const expected = Object.keys(reg.SETTINGS).filter((k) => S.KEYS.includes(k) || S.PREFIXES.some((p) => k.startsWith(p)));
    expect(refused).toEqual(expected);
    for (const k of ['firm_name', 'email_default_to', 'sms_default_from', 'hook_async_ack', 'cloud_tasks_enabled', 'portal_live',
      'dropbox_credential_id', 'email_attachments_blocked_ext', 'firm_closed_days', 'fe-lead_sources', 'my_variable', 'Office-Note2']) {
      expect([k, S.refused(k)]).toEqual([k, false]);
    }
    // a prefix is a prefix: a key that only contains one is not caught by it
    expect(S.refused('not_mcp_x')).toBe(false);
    expect(S.refused('emailit')).toBe(false);
  });

  test('a key is judged as MySQL compares it: case and trailing spaces do not matter, a new key under a prefix is caught', () => {
    for (const k of ['MCP_snippets_enabled', 'Mcp_Snippets_Enabled', 'CASEY_SNIPPET_REVIEW', 'casey_snippet_review ', 'Casey_Web_Lookup   ',
      'CUSTOM_CODE_CHILD_PROCESS', 'EMAIL_IT', 'Email_Domains ', 'SMS_Staff_From', 'APP_URL ', 'ALERT_RECIPIENTS', 'Operator_Access', 'mcp_anything_new', 'MCP_', 'casey_x', 'alert_new']) {
      expect([k, S.refused(k)]).toEqual([k, true]);
    }
    expect(S.fold('Casey_Web_Lookup  ')).toBe('casey_web_lookup');
    expect(S.fold('firm_name')).toBe('firm_name');
  });

  test('fails closed: what is not text, or not a plain key once folded, is refused', () => {
    for (const k of [undefined, null, 0, 1, true, ['casey_snippet_review'], ['firm_name'], { key: 'firm_name' }, '', ' ', ' firm_name', 'firm name',
      'firm_name\t', 'firm_name\n', 'cásey_snippet_review', 'firm.name', '_firm_name', 'casey%5Fsnippet_review', 'x'.repeat(101)]) {
      expect([String(k), S.refused(k)]).toEqual([String(k), true]);
      expect(S.fold(k)).toBeNull();
    }
  });
});
