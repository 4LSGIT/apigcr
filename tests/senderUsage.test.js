// tests/senderUsage.test.js
//
/**
 * What services/senderUsageService.js looks for is a choice, made for every function
 * parameter and every setting that could hold a sender's address: a new one fails here
 * until it is put on a side. The queries: tests/senderUsage.mysql.test.js.
 */
'use strict';

const { FROM_KEYS, FROM_IS_NO_SENDER, FROM_SETTINGS } = require('../services/senderUsageService');
const { SETTINGS } = require('../lib/settingsRegistry');

test('every From-like parameter of every internal function is on a side, and the ones that name a sender are looked for', () => {
  const NAMES_A_SENDER = [
    'court_activity_summary.from', 'forward_as_email.from', 'lead_summary.from', 'report_email.from', 'request_decision.email_from',
    'send_email.from', 'send_email.marketing_sender', 'validate_case_trustee.debug_email_from',
  ];
  const DOES_NOT = [
    'ai_match.from_email', 'court_extract.from_email', 'email_case_match.from_email',                    // the sender of a message that came in
    'create_log.from', 'phone_log.from',                                                                  // goes into a record only
    'business_deadline.from', 'cancel_case_appointments.from', 'get_appointments.from', 'get_events.from', 'run_event_digest.from',   // a date
    'query_db.from',                                                                                      // a table
    'forward_as_sms.from', 'request_decision.sms_from', 'send_mms.from', 'send_sms.from',                 // a phone line
    'advance_stage.only_from', 'advance_stage.only_from_role', 'parse_pdf.from_text', 'storage_move.from_human_link', 'storage_move.from_path',
  ];
  const metas = require('../lib/internal_functions').__getAllMeta();
  const found = [];
  for (const [fn, meta] of Object.entries(metas)) {
    for (const p of meta.params || []) if (/from|sender/i.test(p.name) || p.widget === 'email_from') found.push(`${fn}.${p.name}`);
  }
  expect(found.sort()).toEqual([...NAMES_A_SENDER, ...DOES_NOT].sort());
  expect([...new Set(NAMES_A_SENDER.map((n) => n.split('.')[1]))].sort()).toEqual([...FROM_KEYS].sort());
  // A record's `from` is an address and shares the name: those two are left out by function.
  expect([...FROM_IS_NO_SENDER].sort()).toEqual(['create_log', 'phone_log']);
});

test('every registered setting that holds an email address is on a side', () => {
  const SENT_TO_OR_SHOWN = ['firm_email', 'firm_docs_email', 'email_it', 'email_default_to', 'marketing_reply_to'];
  const all = Object.keys(SETTINGS).filter((k) => SETTINGS[k].type === 'email');
  expect(all.sort()).toEqual([...FROM_SETTINGS, ...SENT_TO_OR_SHOWN].sort());
  for (const k of FROM_SETTINGS) expect([k, typeof SETTINGS[k].label, !!SETTINGS[k].label]).toEqual([k, 'string', true]);
});
