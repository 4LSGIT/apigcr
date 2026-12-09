#!/usr/bin/env node
// scripts/followupsF0Wf27V13.js
//
/**
 * Follow-ups F0 — wf 27 v13: the website acknowledgement (ref/FOLLOWUPS_DESIGN.md
 * §7 and §13 "As built — F0").
 *
 * The ONE source of the v13 change. It builds three files from what is below
 * (and from scripts/followupsF0WebAckCompose.guest.js, step 52's code):
 *
 *   ref/migrations/2026-12-09_wf27_v13_web_ack.json   the definition payload (record)
 *   scripts/followupsF0Wf27V13Draft.snippet.js        console snippet 1: writes the draft
 *   scripts/followupsF0Wf27V13Publish.snippet.js      console snippet 2: publishes it
 *
 *   node scripts/followupsF0Wf27V13.js           CHECK — the three files are what this builds
 *   node scripts/followupsF0Wf27V13.js --write   rewrite them
 *
 * tests/followupsF0.test.js fails when the files drift from this module.
 *
 * THE CHANGE. Base: v12, 50 steps, published 2026-12-01 (V12 below holds every
 * step's label, function and lib/versionDiff stepFingerprint, read live
 * 2026-12-09). Seven steps are APPENDED (51–57) and step 7's two contact-ok
 * branches are pointed at 51 instead of 8; step 57 sends the run on to 8.
 * Nothing is renumbered, so no other target moves.
 *
 *   7  contact ok?        created → 51 (was 8), updated → 51 (was 8), else 27 (unchanged)
 *   51 ack: clean lead?   spam_override set → 8 (a "Not spam" re-entry: no ack);
 *                         spam_final == 'no' → 52; anything else → 8
 *   52 ack: compose       custom_code SAFE: reads the web_ack_* settings, decides
 *                         each channel, fills the texts (one pass) → ack_* vars
 *   53 ack: email?        ack_email == '1' → 54, else 55
 *   54 ack: send email    send_email (from ack_from to ack_to)
 *   55 ack: text?         ack_sms == '1' → 56, else 57
 *   56 ack: send text     send_sms (from ack_sms_from to ack_sms_to)
 *   57 → lead case (8)    set_next 8
 *
 * 52, 54 and 56 are error policy ignore, no retries: a failed compose sets no
 * vars, so 53 and 55 skip both sends; a failed send falls through to the next
 * step; a retry could send twice once a provider has taken the message. An
 * opted-out number is a SKIP (assertNotOptedOut), never a failure. Intake
 * always reaches step 8.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { stepFingerprint } = require('../lib/versionDiff');

const ROOT = path.join(__dirname, '..');
const FILES = {
  payload: 'ref/migrations/2026-12-09_wf27_v13_web_ack.json',
  draft: 'scripts/followupsF0Wf27V13Draft.snippet.js',
  publish: 'scripts/followupsF0Wf27V13Publish.snippet.js',
};
const COMPOSE_SRC = 'scripts/followupsF0WebAckCompose.guest.js';

const WORKFLOW_ID = 27;
const BASE_VERSION = 12;

// v12 as read live 2026-12-09 (workflow_steps, workflow_id 27, version 12):
// [step_number, type, function_name, label, stepFingerprint].
const V12 = Object.freeze([
  [1, "custom_code", null, "format + extract", "5198dfa2d3227cf020c1503c701032f0fb9a866ffd263f59cf7366b4ea8828d3"],
  [2, "internal_function", "evaluate_condition", "spam override?", "cfba7a5a51c4d06c5c0e280e8511a01fdd22371249f05fa37bfa116fd1f6e828"],
  [3, "internal_function", "evaluate_condition", "spam gate", "dc13d9ce1071e5e7bd097ed4ded139fd9e474f0dddb322ce26cbb32ea2897a2d"],
  [4, "internal_function", "evaluate_condition", "need AI case type?", "b824709658a616f5519117ea81585a56d3ce544c7d03195558a029fdd875f4eb"],
  [5, "internal_function", "set_var", "type <- AI", "cd1d1f83559bccf8962eccaab563b40f352ff17f4a0cb53d33167496ecc152f2"],
  [6, "internal_function", "intake_contact", "contact upsert", "31715d6e329a1f9c236b6b617c28c5fa17634afb9ac3b75635c352d661fc8729"],
  [7, "internal_function", "evaluate_condition", "contact ok?", "eec61e2427b9ec835e1de2d44971a494da9a226441924f754429c5682e419224"],
  [8, "internal_function", "intake_case", "lead case (reuse intake)", "ea7cf39d87ca650b2f7dbe2f53dcf66820b6fb967c35034ae9ecae286ef40f5f"],
  [9, "internal_function", "transform", "rounds++", "dba42e45acdc1092c311d96964e17bef9b3d2c126bda627a824631dd66219fcf"],
  [10, "internal_function", "evaluate_condition", "loop cap (3 asks)", "a3954f8643bad166cb5c7adf9cb95c453fa248811050c858bb5d921b87ec09fc"],
  [11, "internal_function", "business_deadline", "business deadline", "d8e40a7f9ef294ffccd4dd715773f6a63157c4c33228f13bc78d93411942fcfe"],
  [12, "internal_function", "request_decision", "HITL: SS decision", "f8d1f9060b9a5d1aa2c31c41255eb1113215aa5807896e4129bc75a404779392"],
  [13, "internal_function", "evaluate_condition", "route SS choice", "459e50f0f5d8ae22f091726f975c509501131ec14a56f2d242847a34aa9f34aa"],
  [14, "internal_function", "advance_stage", "-> consult_booked", "d2d57785c6555a830f25268d5ec5a60be91d362d54013df98e2af4103bcc4cce"],
  [15, "internal_function", "set_next", "end", "14a2095fc2e32ad0d0fed6078c71a8f218c935db286860a28da71c97124c04a4"],
  [16, "internal_function", "advance_stage", "-> contact_made", "ab1d796d8997a81d66fcf8656c67caa3f0a43358979dccc2f47a86d2aab6574e"],
  [17, "internal_function", "set_var", "gate mode: re-arm", "7c5881a6bef7f94fbf1a238be05c00db6150af85538e7e3839701045ead6bdc8"],
  [18, "internal_function", "set_next", "-> gate", "2fd9ac9e12dc4e8651e67cfaad69532743c5a0c87519cff554647f3041cb5976"],
  [19, "internal_function", "advance_stage", "-> reached_out", "a2d78e135e96a5bbba86565c5257bbb45c86da3cfa7813f2180b401a7419e860"],
  [20, "internal_function", "set_var", "gate mode: re-arm", "7c5881a6bef7f94fbf1a238be05c00db6150af85538e7e3839701045ead6bdc8"],
  [21, "internal_function", "set_next", "-> gate", "2fd9ac9e12dc4e8651e67cfaad69532743c5a0c87519cff554647f3041cb5976"],
  [22, "internal_function", "wait_for", "snooze 1d", "bba0455d0f6ad739c39045e119df4265466aa8963b3684dc6c6cca06e9a956e6"],
  [23, "internal_function", "advance_stage", "-> dead_lead", "a4b4085e2fa35a9ac64bd7af7de5b2355542192593632e9edea9f1c087d4161a"],
  [24, "internal_function", "set_next", "end", "14a2095fc2e32ad0d0fed6078c71a8f218c935db286860a28da71c97124c04a4"],
  [25, "internal_function", "send_email", "spam alert -> lead follow-up", "dd538f12414cd52716ad5a3a7d1a278b503c3202b701835c1fe7576ffaa4a47c"],
  [26, "internal_function", "set_next", "end", "14a2095fc2e32ad0d0fed6078c71a8f218c935db286860a28da71c97124c04a4"],
  [27, "internal_function", "create_task", "contact-resolution task", "b9747a3f9f8ba11ed96c7a2c00b738294dc220d600858397cfdf975e5045282a"],
  [28, "internal_function", "set_next", "end", "14a2095fc2e32ad0d0fed6078c71a8f218c935db286860a28da71c97124c04a4"],
  [29, "internal_function", "create_task", "handoff task -> lead follow-up", "29acd3ae38d6a63ccf0e1aaab80622e531ee6f3808db1803e5c4e9bc8f25edaa"],
  [30, "internal_function", "set_next", "end", "14a2095fc2e32ad0d0fed6078c71a8f218c935db286860a28da71c97124c04a4"],
  [31, "internal_function", "set_var", "gate mode: escalate", "7e839f07eb8094d62f3d72a21d4884c09d1d9e551a2b4dcdbb58f334a207d418"],
  [32, "internal_function", "get_appointments", "gate: scheduled appts", "e655625b9b1292d3ba6e4126c425e64455e716021c4325c3c6becb6e0489ea35"],
  [33, "internal_function", "get_appointments", "gate: attended appts", "49907046b9b93afcb776cea9639db1195ccb2c40891f0d335114898ba92107ee"],
  [34, "internal_function", "query_db", "gate: current status", "3b0212f1151febc7e77060f54333cd02844be5a38b112bb7e0c9445240f1c30d"],
  [35, "internal_function", "evaluate_condition", "gate: already moved?", "cdd294c89b77bb3f3355d6be88707c609f08ac3aa26090746227f7a2b3d0ef9a"],
  [36, "internal_function", "evaluate_condition", "gate: rearm or escalate", "518adf42dbe2d5e21fda4949cfeca5d38f2e1b1247ee3841af790a195eb98cc2"],
  [37, "internal_function", "advance_stage", "-> consult_booked (quiet)", "c88e930f0c236f7540a04762ddf2e4ce3a6ca1226d3d0cfbf76dde47c006add6"],
  [38, "internal_function", "set_next", "end", "14a2095fc2e32ad0d0fed6078c71a8f218c935db286860a28da71c97124c04a4"],
  [39, "internal_function", "create_task", "ESCALATE -> lead follow-up", "8bf1e85c1d1ba32a5dedfadefdbe74f6410340465db11b12dabdc1fe7e123254"],
  [40, "internal_function", "set_next", "end (post-escalate)", "a2489487aeb60d50d46c82653bd2fb7c98b6d198f5267462aebca8be9f953477"],
  [41, "internal_function", "query_db", "recid: phone", "bda1bcb18b94bc551e79b4b7d4b4273a526bba31e34c68fd1c905e5cdb8a926b"],
  [42, "internal_function", "query_db", "recid: email", "603037184b7f6f2e93ac4f3ecc39f89125e903851e2d11f66983aec25202ee9f"],
  [43, "internal_function", "query_db", "recid: contacts", "8a3e6ab9a7a2484d9fc2a68c6005d505dcec788d87de1ff558c59c6b3e82e134"],
  [44, "internal_function", "query_ai", "AI spam + case-type v2", "0e1a21a43021a4dd5a4aff8eb2b129cee17bd595f34c025e0a641b1709a388d4"],
  [45, "custom_code", null, "verdict post", "5233bde531c8a37b2477515aa56f41b9b446cfc3739b1bc33bca6175478b470b"],
  [46, "internal_function", "set_next", "-> spam gate (3)", "43ead3bf4b0da1fe783a5e2a31b0fe207abe990ee28d56125afe5a17b749cb30"],
  [47, "internal_function", "create_cta", "mint not-spam CTA", "28594c5b68bed98f01a7426b6f1bb87f23ddac47bd297558e0403c2d74e273f6"],
  [48, "internal_function", "set_next", "-> spam alert (25)", "85208351f160d4e2fc6998ea0f1b57eeb205b9c132c4bd3afbe26f3201cd5e59"],
  [49, "internal_function", "set_var", "override note", "6383473c5e4ca8d9ab2caa80335ef32bfab8370bae5ed3bd56a03453bfd7fcba"],
  [50, "internal_function", "set_next", "-> lead flow (4)", "c72a05bef4dfbe4f387e27415fb6c04b083a7a22283e8fac2495b825779abe4e"],
]);

// The settings step 52 reads (all registered in lib/settingsRegistry.js, home
// firm, section acks — seeded by scripts/followupsF0AckSettings.js) and the
// two firm senders it falls back to.
const ACK_KEYS = Object.freeze(['web_ack_email_on', 'web_ack_sms_on', 'web_ack_sites', 'web_ack_response_time',
  'web_ack_email_subject', 'web_ack_email_body', 'web_ack_sms_body', 'web_ack_email_from', 'web_ack_sms_from']);

const IGNORE = Object.freeze({ strategy: 'ignore', max_retries: 0 });
const S = (k) => '{{setting.' + k + '}}';

function composeCode() {
  return fs.readFileSync(path.join(ROOT, COMPOSE_SRC), 'utf8');
}

/** Step 7 as v12 has it (asserted against V12's fingerprint by the tests). */
const STEP7_V12 = Object.freeze({
  type: 'internal_function', label: 'contact ok?', note: null, error_policy: null,
  config: { params: { else: 27, branches: [
    { then: 8, value: 'created', operator: '==', variable: 'contact_action' },
    { then: 8, value: 'updated', operator: '==', variable: 'contact_action' },
  ] }, function_name: 'evaluate_condition' },
});

/** The v13 steps this change writes: 7 (replaced) and 51–57 (appended), as POST/PUT bodies. */
function v13Steps() {
  return {
    7: {
      type: 'internal_function', label: 'contact ok?', error_policy: null,
      note: 'v13 (Follow-ups F0): created / updated go to 51 (the website acknowledgement), which goes on to 8. else 27 unchanged.',
      config: { params: { else: 27, branches: [
        { then: 51, value: 'created', operator: '==', variable: 'contact_action' },
        { then: 51, value: 'updated', operator: '==', variable: 'contact_action' },
      ] }, function_name: 'evaluate_condition' },
    },
    51: {
      type: 'internal_function', label: 'ack: clean lead?', error_policy: null,
      note: 'Follow-ups F0. The acknowledgement goes only to a screened submission the final verdict cleared (spam_final = no, step 45). A "Not spam" re-entry (spam_override, set by the CTA minted at step 47) and a suspicious verdict get none. Either way the run goes on to 8.',
      config: { params: { else: 8, branches: [
        { then: 8, operator: 'is_not_empty', variable: 'spam_override' },
        { then: 52, value: 'no', operator: '==', variable: 'spam_final' },
      ] }, function_name: 'evaluate_condition' },
    },
    52: {
      type: 'custom_code', label: 'ack: compose', error_policy: IGNORE,
      note: 'Follow-ups F0, safe mode. Settings: Config → Firm → Automated acknowledgements (web_ack_*). Decides each channel (its switch, the site list, the lead\'s address, a sender, a usable text; the text is skipped when the form asked for email) and fills the four tokens first_name, firm.name, firm.phone, response_time in ONE pass (a filled value is never read again). first_name is the first word of the name only when it is 1-30 letters, apostrophes or hyphens, else the greeting reads "Hello,"; any other token the text uses with an empty value turns that channel off (ack_note names it). firm.phone is written (248) 555-0100 when it is 10 digits (or 11 starting with 1); the lead is texted only at 10 digits (or 11 starting with 1). A failure sets nothing and both sends are skipped. Source: scripts/followupsF0WebAckCompose.guest.js.',
      config: {
        code: composeCode(),
        code_mode: 'safe',
        input: {
          sites: S('web_ack_sites'), site: '{{lead_site_short}}',
          email_on: S('web_ack_email_on'), sms_on: S('web_ack_sms_on'),
          subject_tpl: S('web_ack_email_subject'), email_tpl: S('web_ack_email_body'), sms_tpl: S('web_ack_sms_body'),
          response_time: S('web_ack_response_time'),
          email_from: S('web_ack_email_from'), sms_from: S('web_ack_sms_from'),
          email_from_default: S('email_automations'), sms_from_default: S('sms_default_from'),
          firm_name: '{{firm.name}}', firm_phone: '{{firm.phone}}',
          lead_name: '{{lead_name}}', lead_email: '{{lead_email}}', lead_phone: '{{lead_phone_raw}}',
          preferred_contact: '{{body.payload.preferred_contact}}',
        },
      },
    },
    53: {
      type: 'internal_function', label: 'ack: email?', error_policy: null,
      note: 'Follow-ups F0. ack_email is "1" only when step 52 decided to email.',
      config: { params: { then: 54, else: 55, value: '1', operator: '==', variable: 'ack_email' }, function_name: 'evaluate_condition' },
    },
    54: {
      type: 'internal_function', label: 'ack: send email', error_policy: IGNORE,
      note: 'Follow-ups F0. Plain text (the email service escapes it into its HTML part). Shows on the contact\'s Log tab once the sender\'s mailbox mirror records it.',
      config: { params: { from: '{{ack_from}}', to: '{{ack_to}}', subject: '{{ack_subject}}', text: '{{ack_email_text}}' }, function_name: 'send_email' },
    },
    55: {
      type: 'internal_function', label: 'ack: text?', error_policy: null,
      note: 'Follow-ups F0. ack_sms is "1" only when step 52 decided to text.',
      config: { params: { then: 56, else: 57, value: '1', operator: '==', variable: 'ack_sms' }, function_name: 'evaluate_condition' },
    },
    56: {
      type: 'internal_function', label: 'ack: send text', error_policy: IGNORE,
      note: 'Follow-ups F0. An opted-out number is refused by send_sms and recorded as skipped. Shows on the contact\'s Log tab once the line\'s provider reports it.',
      config: { params: { from: '{{ack_sms_from}}', to: '{{ack_sms_to}}', message: '{{ack_sms_text}}' }, function_name: 'send_sms' },
    },
    57: {
      type: 'internal_function', label: '-> lead case (8)', error_policy: null,
      note: 'Follow-ups F0: back to the lead flow.',
      config: { params: { value: 8 }, function_name: 'set_next' },
    },
  };
}

/** A step body as the route stores it, in the shape stepFingerprint reads. */
const asRow = (n, s) => ({ step_number: n, type: s.type, label: s.label, note: s.note, config: s.config, error_policy: s.error_policy });

/**
 * lib/versionDiff.draftFingerprint from the per-step fingerprints alone: it is
 * sha256(canonical([fp1, fp2, …])), and canonical() of an array of strings is
 * '[' + each JSON.stringify'd + ']' (pinned against draftFingerprint by the tests).
 */
const fpOfList = (fps) => require('crypto').createHash('sha256').update('[' + fps.map((f) => JSON.stringify(f)).join(',') + ']').digest('hex');

/** The 57 steps' fingerprints in order, and the whole-draft fingerprint the publish states. */
function plan() {
  const steps = v13Steps();
  const v13 = {};
  for (const [n, s] of Object.entries(steps)) v13[n] = stepFingerprint(asRow(Number(n), s));
  const ordered = [];
  for (const [n, , , , fp] of V12) ordered.push({ n, fp: n === 7 ? v13[7] : fp });
  for (let n = 51; n <= 57; n++) ordered.push({ n, fp: v13[n] });
  const draft = fpOfList(ordered.map((o) => o.fp));
  return { steps, v13, ordered, draft };
}

function payload() {
  const p = plan();
  return {
    _record: 'WF27 (static site hit) v13 — Follow-ups F0, the website acknowledgement (ref/FOLLOWUPS_DESIGN.md §7, §13). ' +
      'Base v12 (50 steps). Steps 51–57 appended; step 7\'s created / updated branches go to 51 instead of 8; nothing renumbered. ' +
      'Written by scripts/followupsF0Wf27V13Draft.snippet.js (expected_base on every write), published by scripts/followupsF0Wf27V13Publish.snippet.js ' +
      '(expected_base with draft_fingerprint; no migrate_in_flight, so runs in flight stay on v12). Built by scripts/followupsF0Wf27V13.js. ' +
      'Settings: web_ack_* (lib/settingsRegistry.js, section acks), seeded by scripts/followupsF0AckSettings.js before the publish.',
    workflow_id: WORKFLOW_ID,
    base_version: BASE_VERSION,
    target_map: {
      before: { 7: { created: 8, updated: 8, else: 27 } },
      after: {
        7: { created: 51, updated: 51, else: 27 },
        51: { spam_override: 8, 'spam_final == no': 52, else: 8 },
        52: 'next (53)', 53: { then: 54, else: 55 }, 54: 'next (55)', 55: { then: 56, else: 57 }, 56: 'next (57)', 57: 8,
      },
      unchanged: 'every other target (2→41/49, 3→47/4, 4→5/6, 10→39/11, 13, 18→32, 21→32, 22→20, 35, 36→39/9, 46→3, 48→25, 50→4)',
    },
    fingerprints: {
      v12_steps: Object.fromEntries(V12.map(([n, , , , fp]) => [n, fp])),
      v12_draft: fpOfList(V12.map(([, , , , fp]) => fp)),
      v13_steps: p.v13,
      v13_draft: p.draft,
    },
    steps: p.steps,
  };
}

// ── The console snippets (CLAUDE.md "An action that needs Fred's own browser
// session"): pasted whole into the main YisraCase window's DevTools console.
// Both fingerprint steps exactly as lib/versionDiff.stepFingerprint does
// (canonical JSON, key order ignored — MySQL re-orders JSON keys on write).

const SNIPPET_LIB = `
  const say = (s) => console.log(s);
  const canonical = (v) => (v === null || v === undefined) ? 'null'
    : Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
    : typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
    : JSON.stringify(v);
  const pj = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (_) { return v; } };
  const tn = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const stepFp = (s) => sha(canonical({ type: s.type, config: pj(s.config), error_policy: pj(s.error_policy), label: tn(s.label), note: tn(s.note) }));
  const listFp = (fps) => sha('[' + fps.map((f) => JSON.stringify(f)).join(',') + ']');
  const read = async () => {
    const r = await apiSend('/workflows/' + PLAN.workflow_id);
    if (!r || r.success !== true || !r.workflow || !Array.isArray(r.steps)) throw new Error('GET /workflows/' + PLAN.workflow_id + ' did not answer with the workflow and its steps');
    r.steps.sort((a, b) => Number(a.step_number) - Number(b.step_number));
    return r;
  };
  // null when the steps are exactly v13 as built; else what differs.
  const v13Diff = async (steps) => {
    if (steps.length !== PLAN.ordered.length) return steps.length + ' steps, expected ' + PLAN.ordered.length;
    const bad = [];
    for (let i = 0; i < steps.length; i++) {
      const want = PLAN.ordered[i];
      if (Number(steps[i].step_number) !== want.n) return 'step numbering is not 1..' + PLAN.ordered.length;
      if (await stepFp(steps[i]) !== want.fp) bad.push(want.n + ' (' + (steps[i].label || '') + ')');
    }
    if (bad.length) return 'steps differ from v13 as built: ' + bad.join(', ');
    const all = await listFp(await Promise.all(steps.map(stepFp)));
    return all === PLAN.draft ? null : 'the whole-draft fingerprint is ' + all + ', expected ' + PLAN.draft;
  };
  const fail = (e) => say('NO-GO — paste this to Claude: ' + (e && e.status ? e.status + ' ' : '') + (e && e.message || e) + (e && e.body ? ' ' + JSON.stringify(e.body).slice(0, 400) : ''));
`;

function snippetPlan(withSteps) {
  const p = plan();
  const out = {
    workflow_id: WORKFLOW_ID, base_version: BASE_VERSION,
    v12: V12.map(([n, , , label, fp]) => [n, label, fp]),
    fp: p.v13, ordered: p.ordered, draft: p.draft,
  };
  if (withSteps) out.steps = p.steps;
  else out.settings = [...ACK_KEYS, 'email_automations', 'sms_default_from'];
  return out;
}

const HEADER = (what) => `// ${what}
// GENERATED by scripts/followupsF0Wf27V13.js from the v13 change it holds — do
// not edit by hand (tests/followupsF0.test.js fails on drift). Follow-ups F0,
// wf 27 v13: the website acknowledgement (ref/FOLLOWUPS_DESIGN.md §13).
// NOT a node script: paste the WHOLE file into the main YisraCase window's
// DevTools console, signed in. Ends on ONE GO / NO-GO line.
`;

function draftSnippet() {
  return HEADER(`scripts/followupsF0Wf27V13Draft.snippet.js — snippet 1 of 2: writes the v13 DRAFT of
// wf 27 and stops BEFORE publish.
//
// Asserts the base first: wf 27 published at v12 with no draft, and each of its
// 50 steps exactly as read on 2026-12-09 (label, config, error policy, note —
// per-step fingerprints). Then appends steps 51–57 and points step 7's created /
// updated branches at 51, every write carrying expected_base (the server
// refuses a write prepared against a workflow that has changed). Re-reads the
// draft and asserts all 57 steps and the whole-draft fingerprint the publish
// snippet will state. Rerunnable: a draft that is this change part-way through
// is resumed; any other draft is a NO-GO that names it and changes nothing.`) + `(async () => {
  const PLAN = ${JSON.stringify(snippetPlan(true))};
${SNIPPET_LIB}
  try {
    let r = await read();
    if (Number(r.workflow.current_version) !== PLAN.base_version) return say('NO-GO — paste this to Claude: wf ' + PLAN.workflow_id + ' is published at v' + r.workflow.current_version + '; this change was built on v' + PLAN.base_version);
    let draft = r.workflow.draft_version == null ? null : Number(r.workflow.draft_version);
    const fps = await Promise.all(r.steps.map(stepFp));
    // What is there must be v12, or v12 plus a prefix of 51–57 (step 7 new only once all seven are in).
    const bad = [];
    for (let i = 0; i < PLAN.v12.length; i++) {
      const [n, label, fp] = PLAN.v12[i];
      const s = r.steps[i];
      if (!s || Number(s.step_number) !== n) { bad.push('step ' + n + ' missing or out of place'); continue; }
      if (fps[i] === fp) continue;
      if (n === 7 && fps[i] === PLAN.fp[7] && r.steps.length === PLAN.ordered.length) continue;
      bad.push(n + ' (' + label + ')');
    }
    for (let i = PLAN.v12.length; i < r.steps.length; i++) {
      const n = i + 1;
      if (Number(r.steps[i].step_number) !== n || !PLAN.fp[n] || fps[i] !== PLAN.fp[n]) bad.push(n + ' (' + (r.steps[i].label || '') + ')');
    }
    if (draft === null && r.steps.length !== PLAN.v12.length) bad.push(r.steps.length + ' steps published, expected ' + PLAN.v12.length);
    if (bad.length) {
      return say(draft === null
        ? 'NO-GO — paste this to Claude: wf ' + PLAN.workflow_id + ' v' + PLAN.base_version + ' is not the base this change was built on (read 2026-12-09): ' + bad.join(', ') + '. Nothing was written.'
        : 'NO-GO — paste this to Claude: wf ' + PLAN.workflow_id + ' has a draft (v' + draft + ', ' + r.steps.length + ' steps) that is not this change in progress: ' + bad.join(', ') + '. Nothing was written. Discard it in the editor, or ask Claude.');
    }
    if (draft === null && r.workflow.in_flight_executions) say('  note: ' + r.workflow.in_flight_executions + ' run(s) of wf ' + PLAN.workflow_id + ' are in flight; they stay on v' + PLAN.base_version + ' (the publish snippet does not migrate them).');
    let count = r.steps.length;
    for (let n = count + 1; n <= PLAN.ordered.length; n++) {
      const s = PLAN.steps[n];
      const res = await apiSend('/workflows/' + PLAN.workflow_id + '/steps', 'POST', {
        type: s.type, config: s.config, error_policy: s.error_policy, label: s.label, note: s.note,
        expected_base: { draft_version: draft, step_count: count },
      });
      if (!res || res.success !== true || Number(res.stepNumber) !== n) return say('NO-GO — paste this to Claude: adding step ' + n + ' answered ' + JSON.stringify(res) + '. Rerun this snippet to resume.');
      count++;
      if (draft === null) {
        draft = Number((await read()).workflow.draft_version);
        if (!draft) return say('NO-GO — paste this to Claude: the first write made no draft. Rerun this snippet to resume.');
      }
      say('  ✓ step ' + n + ' — ' + s.label + ' (draft v' + draft + ')');
    }
    r = await read();
    const s7 = r.steps.find((x) => Number(x.step_number) === 7);
    if (await stepFp(s7) !== PLAN.fp[7]) {
      const s = PLAN.steps[7];
      const res = await apiSend('/workflows/' + PLAN.workflow_id + '/steps/7', 'PUT', {
        type: s.type, config: s.config, error_policy: s.error_policy, label: s.label, note: s.note,
        expected_base: { draft_version: draft, step_count: PLAN.ordered.length, step_fingerprint: PLAN.v12[6][2] },
      });
      if (!res || res.success !== true) return say('NO-GO — paste this to Claude: replacing step 7 answered ' + JSON.stringify(res) + '. Rerun this snippet to resume.');
      say('  ✓ step 7 — contact ok? now goes to 51');
    }
    r = await read();
    if (Number(r.workflow.draft_version) !== draft || Number(r.workflow.current_version) !== PLAN.base_version) return say('NO-GO — paste this to Claude: after the writes wf ' + PLAN.workflow_id + ' reads current v' + r.workflow.current_version + ', draft v' + r.workflow.draft_version + ' (expected v' + PLAN.base_version + ' and v' + draft + ')');
    const diff = await v13Diff(r.steps);
    if (diff) return say('NO-GO — paste this to Claude: the draft re-read is not v13 as built — ' + diff);
    say('GO — wf ' + PLAN.workflow_id + ' draft v' + draft + ' holds v13 as built (' + r.steps.length + ' steps, fingerprint ' + PLAN.draft.slice(0, 12) + '…); NOTHING IS PUBLISHED. Next, once the settings are seeded and the backend is live: paste scripts/followupsF0Wf27V13Publish.snippet.js.');
  } catch (e) { fail(e); }
})();
`;
}

function publishSnippet() {
  return HEADER(`scripts/followupsF0Wf27V13Publish.snippet.js — snippet 2 of 2: PUBLISHES the v13 draft
// of wf 27 that snippet 1 wrote.
//
// Refuses unless: wf 27 is published at v12 with a draft whose 57 steps are
// exactly v13 as built (per-step and whole-draft fingerprints), and every
// setting step 52 reads exists and is registered (the seed ran and the backend
// that registers them is live — a missing setting fails step 52, and no
// acknowledgement goes out). Publishes with expected_base { draft_version,
// step_count, draft_fingerprint } (the server refuses a draft changed since),
// without migrate_in_flight (runs in flight stay on v12), and re-reads the
// published version. A rerun once v13 is live (no draft over it, every step
// as built) ends on "GO — already published, nothing to do".`) + `(async () => {
  const PLAN = ${JSON.stringify(snippetPlan(false))};
${SNIPPET_LIB}
  try {
    let r = await read();
    if (Number(r.workflow.current_version) !== PLAN.base_version) {
      // A rerun after a successful publish: the live version, with no draft over
      // it, IS v13 as built (every step and the whole-version fingerprint).
      if (r.workflow.draft_version == null && Number(r.workflow.current_version) > PLAN.base_version && (await v13Diff(r.steps)) === null) {
        return say('GO — already published, nothing to do: wf ' + PLAN.workflow_id + ' v' + r.workflow.current_version + ' is v13 as built (fingerprint ' + PLAN.draft.slice(0, 12) + '…).');
      }
      return say('NO-GO — paste this to Claude: wf ' + PLAN.workflow_id + ' is published at v' + r.workflow.current_version + (r.workflow.draft_version == null ? '' : ' with draft v' + r.workflow.draft_version) + ', expected v' + PLAN.base_version + ' with the v13 draft, or v13 as built already live. Nothing was published.');
    }
    if (r.workflow.draft_version == null) return say('NO-GO — paste this to Claude: wf ' + PLAN.workflow_id + ' has no draft — run scripts/followupsF0Wf27V13Draft.snippet.js first');
    const draft = Number(r.workflow.draft_version);
    const diff = await v13Diff(r.steps);
    if (diff) return say('NO-GO — paste this to Claude: draft v' + draft + ' is not v13 as built — ' + diff + '. Nothing was published.');
    const st = await apiSend('/api/app-settings?home=firm');
    const rows = new Map(((st && st.settings) || []).map((x) => [x.key, x]));
    const missing = PLAN.settings.filter((k) => !rows.has(k) || rows.get(k).exists !== true || rows.get(k).registered !== true);
    if (missing.length) return say('NO-GO — paste this to Claude: settings missing or not registered: ' + missing.join(', ') + ' (deploy the F0 backend, then seed them with node scripts/followupsF0AckSettings.js --apply). Nothing was published.');
    const v = (k) => String(rows.get(k).value == null ? '' : rows.get(k).value);
    say('  settings: email ' + (v('web_ack_email_on').trim() === '0' ? 'OFF' : 'on') + ', text ' + (v('web_ack_sms_on').trim() === '0' ? 'OFF' : 'on') + ', sites "' + v('web_ack_sites') + '", promise "' + v('web_ack_response_time') + '", email from ' + (v('web_ack_email_from') || v('email_automations') + ' (default)') + ', text from ' + (v('web_ack_sms_from') || v('sms_default_from') + ' (default)'));
    const res = await apiSend('/workflows/' + PLAN.workflow_id + '/publish', 'POST', {
      expected_base: { draft_version: draft, step_count: PLAN.ordered.length, draft_fingerprint: PLAN.draft },
    });
    if (!res || res.success !== true || Number(res.published_version) !== draft || Number(res.previous_version) !== PLAN.base_version) return say('NO-GO — paste this to Claude: the publish answered ' + JSON.stringify(res));
    r = await read();
    if (Number(r.workflow.current_version) !== draft || r.workflow.draft_version != null) return say('NO-GO — paste this to Claude: after the publish wf ' + PLAN.workflow_id + ' reads current v' + r.workflow.current_version + ', draft ' + r.workflow.draft_version + ' (expected v' + draft + ', none)');
    const after = await v13Diff(r.steps);
    if (after) return say('NO-GO — paste this to Claude: published v' + draft + ' re-read is not v13 as built — ' + after);
    say('GO — wf ' + PLAN.workflow_id + ' v' + draft + ' is live (' + r.steps.length + ' steps, fingerprint ' + PLAN.draft.slice(0, 12) + '…): the next website lead the screen clears is acknowledged. Runs already in flight stay on v' + PLAN.base_version + '.');
  } catch (e) { fail(e); }
})();
`;
}

function build() {
  return {
    [FILES.payload]: JSON.stringify(payload(), null, 2) + '\n',
    [FILES.draft]: draftSnippet(),
    [FILES.publish]: publishSnippet(),
  };
}

module.exports = { build, draftSnippet, publishSnippet, snippetPlan, fpOfList, V12, ACK_KEYS, STEP7_V12, v13Steps, plan, payload, asRow, FILES, WORKFLOW_ID, BASE_VERSION, composeCode };

if (require.main === module) {
  const write = process.argv.includes('--write');
  const unknown = process.argv.slice(2).filter((a) => a !== '--write');
  if (unknown.length) { console.log(`unknown argument ${unknown.join(' ')}\nNO-GO`); process.exit(1); }
  const out = build();
  const stale = Object.entries(out).filter(([f, txt]) => !fs.existsSync(path.join(ROOT, f)) || fs.readFileSync(path.join(ROOT, f), 'utf8') !== txt).map(([f]) => f);
  if (write) {
    for (const [f, txt] of Object.entries(out)) fs.writeFileSync(path.join(ROOT, f), txt);
    for (const [f, txt] of Object.entries(out)) if (fs.readFileSync(path.join(ROOT, f), 'utf8') !== txt) { console.log(`${f} did not take the write\nNO-GO`); process.exit(1); }
    console.log(`GO — wrote ${Object.keys(out).join(', ')} (v13 draft fingerprint ${plan().draft})`);
  } else if (stale.length) {
    console.log(`NO-GO — stale: ${stale.join(', ')}. Run: node scripts/followupsF0Wf27V13.js --write`); process.exit(1);
  } else {
    console.log(`GO — the payload and both snippets are what this module builds (v13 draft fingerprint ${plan().draft})`);
  }
}
