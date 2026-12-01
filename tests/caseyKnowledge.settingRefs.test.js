// tests/caseyKnowledge.settingRefs.test.js
//
/**
 * Casey can find how automations name staff (2026-12-01: "casey seems to not
 * know how this works").
 *
 * WHY IT DID NOT: services/casey/knowledge.js indexes manual chapters with
 * code blocks removed (every example of the placeholders was in one), ranks by
 * raw term count (the largest chapters won and none mentioned settings), and
 * stripped EVERY underscore from the text while queries keep them — so no
 * snake_case name (params_mapping, office_alerts_to) could ever match.
 *
 * WHAT IS LOCKED
 *   - The questions staff actually ask put chapter 17 first.
 *   - snake_case identifiers are findable.
 *   - Chapter 17 says, in indexed prose, the facts an answer needs.
 *   - The system prompt points at it.
 *
 * Run: npx jest tests/caseyKnowledge.settingRefs.test.js
 */
'use strict';

const knowledge = require('../services/casey/knowledge');
const CH17 = '03-YisraFlow/17-settings-and-staff-in-automations';

test.each([
  'how do I use a setting in an automation',
  'setting placeholder staff email in a rule',
  'user placeholder look up assignee email in workflow',
  'who gets deadline tasks setting',
])('"%s" → chapter 17 first', (q) => {
  expect(knowledge.search(q, 5)[0].manual_path).toBe(CH17);
});

// A question about one subsystem rightly ranks that subsystem's chapter first;
// its opening note must then carry the answer, with chapter 17 close behind.
test.each([
  ['send email to staff from an email rule without a lookup', '03-YisraFlow/10-ingest'],
  ['can a scheduled job read a setting', '03-YisraFlow/04-scheduled-jobs'],
])('"%s" → the subsystem chapter, whose excerpt points at the placeholders', (q, chapter) => {
  const hits = knowledge.search(q, 5);
  expect(hits[0].manual_path).toBe(chapter);
  expect(hits[0].excerpt).toMatch(/setting placeholder \(setting\.KEY/);
  expect(hits[0].excerpt).toContain('chapter 17');
  expect(hits.slice(0, 3).map((h) => h.manual_path)).toContain(CH17);
});

test('snake_case identifiers are findable', () => {
  expect(knowledge.search('office_alerts_to', 8).map((h) => h.manual_path)).toContain(CH17);
  expect(knowledge.search('deadline_tasks_to', 3)[0].manual_path).toBe(CH17);
  expect(knowledge.search('params_mapping', 8).length).toBeGreaterThan(0);
});

test('chapter 17 carries the facts in indexed prose (not only in code blocks)', () => {
  const fs = require('fs'); const path = require('path');
  const md = fs.readFileSync(path.join(__dirname, '..', 'manual', `${CH17}.md`), 'utf8').replace(/```[\s\S]*?```/g, ' ');
  for (const fact of ['setting.office_alerts_to.email', 'user(PATH).FIELD', 'Secrets never resolve', 'Active staff only',
    'any value that contains double curly braces', 'users.default_phone', 'it_tasks_to', 'court_summary_to']) {
    expect(md).toContain(fact);
  }
});

test('the Casey prompt names the placeholders and the chapter', () => {
  const text = require('../lib/caseyPrompt')._TEXT;
  expect(text).toContain('{{setting.KEY}}');
  expect(text).toContain('{{user(PATH).FIELD}}');
  expect(text).toContain('17-settings-and-staff-in-automations');
});
