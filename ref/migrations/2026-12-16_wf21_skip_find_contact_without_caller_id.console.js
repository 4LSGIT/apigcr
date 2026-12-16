/*
 * ref/migrations/2026-12-16_wf21_skip_find_contact_without_caller_id.console.js
 *
 * wf21 "wf_quo_call" — stop find_contact from failing on calls with no caller
 * ID. Paste into the DevTools console of a logged-in app.4lsg.com tab (the
 * SHELL, where `apiSend` is defined).
 *
 * WHY: a blocked / anonymous caller reaches wf21 with their_number = "" (Quo
 * sends no number). Step 2 find_contact then fails "find_contact requires
 * phone or email", the run ends completed_with_errors, and the failure digest
 * carries a workflow:21 warning (4 so far: 2026-06-08, 12-04, 12-10, 12-14 —
 * all missed calls to 9800). Harmless — step 3 (inbound + exactly one match)
 * was false anyway — but it is noise in IT's digest.
 *
 * CHANGE (v1 → v2): insert an evaluate_condition guard at step 2. The
 * add-step route's branch-target remap moves the old step 3's `then` from 4
 * to 5; the guard's own targets are written against post-insert numbering
 * (the route never remaps the incoming config).
 *     1 phone_log                    (unchanged — the call is still logged)
 *     2 Caller ID present?           their_number is_not_empty → then 3 / else end
 *     3 find_contact                 (was 2)
 *     4 evaluate_condition           inbound + exactly one match → then 5 / else end (was 3, then 4)
 *     5 cancel_sequences             (was 4)
 * Behaviour is unchanged for every call that has a number (outbound,
 * inbound matched, inbound unmatched); a no-caller-ID call now ends after
 * step 1 as `completed` instead of failing step 2.
 *
 * GUARDS (nothing publishes unless the draft is exactly the one reviewed):
 *   - base: published v1, no draft, 4 steps of the expected functions;
 *   - insert carries expected_base {draft_version:null, step_count:4,
 *     step_fingerprint of the find_contact it displaces} — a drifted base is
 *     a 409 and writes nothing;
 *   - the draft is checked step by step; a failed check discards the draft;
 *   - publish carries expected_base {draft_version, step_count:5,
 *     draft_fingerprint} — computed with lib/versionDiff over the live v1
 *     rows plus this edit; a mismatch is a 409, and the draft is discarded.
 * Validated against lib/versionDiff validateWorkflowDraft: no errors or
 * warnings. Exercised end to end against the real routes/workflows.js by
 * tests/wf21NoCallerIdSnippet.test.js.
 *
 * IN-FLIGHT: none to migrate — wf21 has no waits, a run finishes in seconds,
 * and a run already started on v1 keeps running v1 (no migrate_in_flight).
 *
 * ROLLBACK: republish v1 from the workflow editor's version history.
 *
 * SUCCESS: one console line starting "GO — wf21 v1 → v2 published".
 */
await (async () => {
  const WF = 21;
  // lib/versionDiff fingerprints (see header). Recompute if the base changes.
  const FP_FIND_CONTACT = '0056f438765be9f2105e365e9f2674148cab941dd6d5219c72aef0c07ed8fecb';
  const FP_DRAFT = '926df5588da43c8eec1d3f4e9f660e2dd46ff4d0e7e51fe50296d11e4ff305fc';
  const GUARD = {
    type: 'internal_function',
    label: 'Caller ID present?',
    note: 'Calls with no caller ID (blocked/anonymous) arrive with their_number = "". Step 1 has already logged the call; with no number there is no contact to find, and find_contact refuses an empty phone (the \'find_contact requires phone or email\' warnings). So end here.',
    config: {
      function_name: 'evaluate_condition',
      params: { variable: 'their_number', operator: 'is_not_empty', then: 3, else: null },
      _comment: 'No caller ID → end after logging. else null = end (control steps never fall through).',
    },
  };
  const cfgOf = (s) => (typeof s.config === 'string' ? JSON.parse(s.config) : s.config);
  const fns = (steps) => steps.map((s) => cfgOf(s).function_name);
  const fail = (msg) => { console.error('NO-GO — ' + msg); throw new Error(msg); };
  const why = (e) => (e && e.body ? JSON.stringify(e.body) : String(e && e.message));
  const discard = async (reason) => {
    try { await apiSend(`/workflows/${WF}/discard-draft`, 'POST', {}); }
    catch (e) { fail(`${reason} — AND discarding the draft failed (${why(e)}); discard it in the editor`); }
    fail(`${reason} — draft discarded, v1 still live`);
  };

  // ── 1. assert the base we expect (published v1, no draft) ──
  const base = await apiSend(`/workflows/${WF}`);
  if (base.workflow.name !== 'wf_quo_call') fail(`wf${WF} is "${base.workflow.name}", not wf_quo_call`);
  if (base.has_draft) fail(`wf${WF} already has an unpublished draft (v${base.workflow.draft_version}) — inspect/discard it first`);
  const wantBase = ['phone_log', 'find_contact', 'evaluate_condition', 'cancel_sequences'];
  if (JSON.stringify(fns(base.steps)) !== JSON.stringify(wantBase)) fail('base steps differ: ' + JSON.stringify(fns(base.steps)));
  const b3 = cfgOf(base.steps[2]).params;
  if (!(Number(b3.then) === 4 && b3.else == null)) fail('step 3 is not "then 4 / else end": ' + JSON.stringify(b3));
  const fromVersion = base.workflow.current_version;

  // ── 2. insert the guard at 2 (route remaps old step 3's then 4 → 5) ──
  let ins;
  try {
    ins = await apiSend(`/workflows/${WF}/steps`, 'POST', {
      stepNumber: 2, ...GUARD,
      expected_base: { draft_version: null, step_count: 4, step_fingerprint: FP_FIND_CONTACT },
    });
  } catch (e) {
    fail(`insert refused, nothing written: ${why(e)}`);
  }

  // ── 3. assert the draft before publishing ──
  const d = await apiSend(`/workflows/${WF}`);
  const problems = [];
  const rewritten = (ins && ins.remap && ins.remap.rewritten) || [];
  const warnings = (ins && ins.remap && ins.remap.warnings) || [];
  if (!d.has_draft) problems.push('no draft after insert');
  if (JSON.stringify(rewritten) !== JSON.stringify(['step 4: evaluate_condition.then 4→5'])) problems.push('remap: ' + JSON.stringify(rewritten));
  if (warnings.length) problems.push('remap warnings: ' + JSON.stringify(warnings));
  const wantDraft = ['phone_log', 'evaluate_condition', 'find_contact', 'evaluate_condition', 'cancel_sequences'];
  if (JSON.stringify(fns(d.steps)) !== JSON.stringify(wantDraft)) problems.push('draft steps: ' + JSON.stringify(fns(d.steps)));
  else {
    const g = cfgOf(d.steps[1]).params, c = cfgOf(d.steps[3]).params;
    if (!(g.variable === 'their_number' && g.operator === 'is_not_empty' && Number(g.then) === 3 && g.else == null))
      problems.push('step 2 guard: ' + JSON.stringify(g));
    if (cfgOf(d.steps[2]).params.phone !== '{{their_number}}') problems.push('step 3 is not the find_contact on their_number');
    if (!(Number(c.then) === 5 && c.else == null)) problems.push('step 4 should be then 5 / else end: ' + JSON.stringify(c));
  }
  if (problems.length) await discard('draft check failed: ' + problems.join(' | '));

  // ── 4. publish (pinned to the exact reviewed draft) and confirm ──
  try {
    await apiSend(`/workflows/${WF}/publish`, 'POST', {
      expected_base: { draft_version: d.workflow.draft_version, step_count: 5, draft_fingerprint: FP_DRAFT },
    });
  } catch (e) {
    await discard('publish refused: ' + why(e));
  }
  const after = await apiSend(`/workflows/${WF}`);
  if (after.has_draft || after.steps.length !== 5 || !(after.workflow.current_version > fromVersion))
    fail('publish did not land as expected: ' + JSON.stringify({ has_draft: after.has_draft, steps: after.steps.length, v: after.workflow.current_version }));
  console.log(`GO — wf${WF} v${fromVersion} → v${after.workflow.current_version} published (5 steps; no-caller-ID calls end after logging).`);
})();
