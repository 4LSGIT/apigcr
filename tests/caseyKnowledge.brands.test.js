// tests/caseyKnowledge.brands.test.js
//
/**
 * Casey can answer the questions staff ask about brands (Brands BR2).
 *
 * Casey answers product questions from the manual through search_docs
 * (services/casey/knowledge.js) and reads `brands` / `appts.brand_id` through
 * the report manifest. This locks, on the REAL search function over the REAL
 * manual:
 *   - the questions staff will ask reach the brands chapter;
 *   - the chapter carries the facts an answer needs in INDEXED prose (code
 *     blocks are stripped before indexing — a fact that lives only in one is
 *     invisible to Casey);
 *   - the system prompt names the two placeholder families and the chapter;
 *   - the schema notes Casey reads say what brand_id means.
 *
 * Run: npx jest tests/caseyKnowledge.brands.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const knowledge = require('../services/casey/knowledge');

const BRANDS = '05-Subsystems/18-brands';

test.each([
  'how do I set up a brand',
  'set up a new brand checklist',
  'what does {{brand.sms_from}} do',
  'virtual mediation center branding',
  'which number do branded appointment reminders come from',
  'firm.public_url placeholder',
  'what does retiring a brand do to its appointments',
])('"%s" → the brands chapter first', (q) => {
  expect(knowledge.search(q, 5)[0].manual_path).toBe(BRANDS);
});

// A question that never says "brand" competes with every chapter about texts;
// the brands chapter must still be among the results Casey is handed (5).
test.each([
  'why did the client get a text from the wrong number',
  'client text came from the wrong number',
  'which line do mediation reminders text from',
])('"%s" → the brands chapter is among the five results', (q) => {
  expect(knowledge.search(q, 5).map((h) => h.manual_path)).toContain(BRANDS);
});

test('a placeholder question finds the templating chapter too, and it points at brands', () => {
  const hits = knowledge.search('what does {{brand.sms_from}} do', 5).map((h) => h.manual_path);
  expect(hits.slice(0, 2)).toEqual([BRANDS, '03-YisraFlow/06-variables-templating']);
  const md = fs.readFileSync(path.join(__dirname, '..', 'manual', '03-YisraFlow', '06-variables-templating.md'), 'utf8');
  expect(md.replace(/```[\s\S]*?```/g, ' ')).toMatch(/`\{\{brand\.X\}\}` — the brand's own stored value/);
  expect(md).toContain('(../05-Subsystems/18-brands.md)');
});

test('snake_case names are findable', () => {
  expect(knowledge.search('brand_id', 3).map((h) => h.manual_path)).toContain(BRANDS);
  expect(knowledge.search('sms_from email_from', 5).map((h) => h.manual_path)).toContain(BRANDS);
});

test('the brands chapter carries the facts in indexed prose (not only in code blocks)', () => {
  const md = fs.readFileSync(path.join(__dirname, '..', 'manual', `${BRANDS}.md`), 'utf8').replace(/```[\s\S]*?```/g, ' ');
  for (const fact of [
    '## What a brand changes for a client', '### What a brand does not change', '## Set up a new brand',
    'wrong number', 'Virtual Mediation Center',
    '`{{firm.X}}` is merged', '`{{brand.X}}` is the brand\'s own value only',
    'users.default_phone',                                   // the sender idiom, named outside its code block
    'No brand = the firm',
    'Each detail falls back **on its own**',
    '### Appointments staff create', 'The firm (no brand)', "### A brand's marketing emails", 'None — leave this line out', '### A campaign sent as a brand', 'Workflow steps', 'Opt-outs',
    'firm.attorney_name',
    'appts.brand_id',
  ]) expect(md).toContain(fact);
});

test('the system prompt names both placeholder families, where they work, and the chapter', () => {
  const text = require('../lib/caseyPrompt')._TEXT;
  expect(text).toMatch(/\{\{firm\.FIELD\}\}/);
  expect(text).toMatch(/\{\{brand\.FIELD\}\}/);
  // workflow steps: bare tokens, anchored on the run (BR6d)
  expect(text).toMatch(/not in e-sign fields or portal cards/);
  expect(text).toMatch(/In workflow steps they work bare \(no \|default: or other modifier\) and read the RUN's own appointment, else its case/);
  expect(text).not.toMatch(/not in workflow steps/);
  // campaigns: the firm's six snapshot fields exist; the brand and the merge do not
  expect(text).toMatch(/A MARKETING campaign has only \{\{firm\.name\}\}/);
  expect(text).toMatch(/sent as a brand — the brand's name, phone and address and the three footer lines as the brand sets them \(brands\.marketing_footer/);
  expect(text).not.toMatch(/MARKETING campaign has no brand/);
  // BR7: an operational campaign may carry one
  expect(text).toMatch(/An OPERATIONAL campaign may be sent as a brand \(campaigns\.brand_id/);
  expect(text).not.toMatch(/not in workflow steps, campaigns/);
  expect(text).toContain('05-Subsystems/18-brands');
  expect(text).toMatch(/appts\.brand_id/);
});

test('the schema notes Casey reads explain brand_id and the brands table', () => {
  const ctx = require('../lib/reportSchema/manifest').toPromptContext();
  expect(ctx).toMatch(/brand_id[^\n]*brands\.id/);
  expect(ctx).toMatch(/NULL = the firm itself/);
  expect(ctx).toMatch(/A NULL column means the brand uses the firm's own value/);
  expect(ctx).toMatch(/sms_from[^\n]*NULL = the firm's default line/);
});

test('BR5d: a case\'s brand and staff, and a brand\'s default person, are columns Casey and reports can read', () => {
  const { TABLES, isDeniedColumn, toPromptContext } = require('../lib/reportSchema/manifest');
  const ctx = toPromptContext();
  for (const [table, col, join, nul] of [
    ['cases', 'brand_id', 'brands.id', 'NULL = the firm itself'],
    ['cases', 'staff_user', 'users.user', 'NULL = nobody set'],
    ['brands', 'staff_user', 'users.user', "NULL = the firm's default"],
  ]) {
    const c = TABLES[table].columns[col];
    expect(c).toBeTruthy();
    expect(c.note).toContain(join);
    expect(c.note).toContain(nul);
    expect(isDeniedColumn(col)).toBe(false);
    expect(ctx).toContain(c.note);
  }
  // the case's person is not the appointment's: the note says where that one lives
  expect(TABLES.cases.columns.staff_user.note).toMatch(/appts\.appt_with/);
  const text = require('../lib/caseyPrompt')._TEXT;
  expect(text).toMatch(/cases\.brand_id/);
  expect(text).toMatch(/cases\.staff_user/);
  expect(text).toMatch(/brands\.staff_user/);
});
