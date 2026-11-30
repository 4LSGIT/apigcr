/**
 * tests/deepLinks.test.js — lib/deepLinks.js (AUTO_UI S1b, 2026-11-30).
 *
 * The server mints staff-shell links to automation runs for the failure
 * digest and for request_decision. The link's REST must be a rest the
 * Automations manager actually accepts, so the server's closed table is pinned
 * against the manager's own RECORD_KINDS literal (read from the shipped
 * public/automationManager.html, not a copy) and every minted rest is run
 * through the real public/js/ycSubTab.js grammar.
 *
 *   npx jest tests/deepLinks.test.js
 */
'use strict';

jest.mock('../lib/firmConfig', () => ({
  cfg: jest.fn((k) => (k === 'app_url' ? 'https://app.4lsg.com/' : 'auto@4lsg.com')),
  publicUrl: jest.fn(() => 'https://4lsg.com'),
  REGISTRY: jest.requireActual('../lib/firmConfig').REGISTRY,
}));

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { automationLink, AUTOMATION_RECORDS } = require('../lib/deepLinks');
const firmConfig = require('../lib/firmConfig');

const ROOT = path.join(__dirname, '..');
const MANAGER = fs.readFileSync(path.join(ROOT, 'public/automationManager.html'), 'utf8');

function managerRecordKinds() {
  const start = MANAGER.indexOf('const RECORD_KINDS = Object.freeze({');
  if (start < 0) throw new Error('RECORD_KINDS not found in automationManager.html');
  let depth = 0;
  for (let i = MANAGER.indexOf('{', start); i < MANAGER.length; i++) {
    if (MANAGER[i] === '{') depth++;
    else if (MANAGER[i] === '}' && --depth === 0) {
      return vm.runInNewContext('(' + MANAGER.slice(MANAGER.indexOf('{', start), i + 1) + ')');
    }
  }
  throw new Error('RECORD_KINDS: unbalanced');
}

function ycSubTab() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public/js/ycSubTab.js'), 'utf8'), ctx);
  return ctx.window.ycSubTab;
}

describe('AUTOMATION_RECORDS mirrors the manager grammar', () => {
  test('every server kind names a manager sub-page and one of ITS record kinds (primary → no suffix, secondary → the suffix)', () => {
    const kinds = managerRecordKinds();
    for (const [name, spec] of Object.entries(AUTOMATION_RECORDS)) {
      const m = kinds[spec.sub];
      expect([name, !!m]).toEqual([name, true]);
      if (spec.kind === null) expect([name, typeof m.primary]).toEqual([name, 'string']);   // a bare <sub>~<id> IS that pane's primary record
      else expect([name, m.secondary.includes(spec.kind)]).toEqual([name, true]);
    }
    // and every run kind the manager knows has a server name (a new pane kind must join both tables)
    const served = new Set(Object.values(AUTOMATION_RECORDS).filter((s) => s.kind).map((s) => `${s.sub}~${s.kind}`));
    for (const [sub, m] of Object.entries(kinds)) {
      for (const k of m.secondary) expect([sub, k, served.has(`${sub}~${k}`)]).toEqual([sub, k, true]);
    }
    expect(Object.isFrozen(AUTOMATION_RECORDS)).toBe(true);
  });

  test('every minted rest passes the shell grammar: ≤ 4 segments, valid charset, canonical', () => {
    const grammar = ycSubTab();
    for (const name of Object.keys(AUTOMATION_RECORDS)) {
      const url = new URL(automationLink(name, 41384));
      const open = url.searchParams.get('open');
      const rest = open.slice(open.indexOf('~') + 1);           // the head is the shell's; the rest is the manager's
      expect([name, grammar.normalize(rest)]).toEqual([name, rest]);
      expect(rest.split('~').length).toBeLessThanOrEqual(grammar.MAX_DEPTH);
    }
  });
});

describe('automationLink', () => {
  test('the shape: app_url (trailing slash stripped) + the tabMore alias head + the manager rest', () => {
    expect(automationLink('workflow_execution', 11299)).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~workflows~11299~execution');
    expect(automationLink('hook_execution', '41384')).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~hooks~41384~execution');
    expect(automationLink('sequence_enrollment', 812)).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~sequences~812~enrollment');
    expect(automationLink('scheduled_job', 3)).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~scheduledJobs~3');
    expect(automationLink('trigger_execution', 900)).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~triggers~900~execution');
    expect(automationLink('email_ingest_execution', 7)).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~emailIngest~7~execution');
    expect(automationLink('phone_ingest_execution', 4529)).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~phoneIngest~4529~execution');
    // the head is the alias, never the firm-page head the shell writes for itself
    expect(automationLink('workflow_execution', 1)).toMatch(/\?open=tabMore~/);
    expect(automationLink('workflow_execution', 1)).not.toMatch(/firm:more/);
  });

  test('a bad id or an unknown kind → null, so the caller omits the line', () => {
    for (const bad of [0, -1, 'x', '12a', 1e10 + 1, '', null, undefined, NaN, 1.5, '00000000000']) {
      expect([bad, automationLink('workflow_execution', bad)]).toEqual([bad, null]);
    }
    expect(automationLink('execution', 5)).toBeNull();
    expect(automationLink('workflow', 5)).toBeNull();   // a primary record kind the server does not mint
    expect(automationLink('', 5)).toBeNull();
  });

  test('reads app_url per call; falls back to the production host when it is unset', () => {
    firmConfig.cfg.mockImplementationOnce(() => 'https://staging.example.test');
    expect(automationLink('scheduled_job', 3)).toBe('https://staging.example.test/?open=tabMore~moreAutomations~scheduledJobs~3');
    firmConfig.cfg.mockImplementationOnce(() => '');
    expect(automationLink('scheduled_job', 3)).toBe('https://app.4lsg.com/?open=tabMore~moreAutomations~scheduledJobs~3');
  });

  test('the staff shell, never the public landing host', () => {
    automationLink('workflow_execution', 1);
    expect(firmConfig.cfg).toHaveBeenCalledWith('app_url');
    expect(firmConfig.publicUrl).not.toHaveBeenCalled();
  });
});
