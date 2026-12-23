/**
 * Petition intake — the outcomes a person must hear about, and the HTTP door.
 * The db is a scripted stub, so these run in CI; the matching SQL itself is
 * proven on a real engine in tests/petitionIntake.mysql.test.js.
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => next());

const express = require('express');
const contactService = require('../services/contactService');
const caseService = require('../services/caseService');
const pipelineService = require('../services/pipelineService');
const domainEvents = require('../lib/domainEvents');
const { processPetition } = require('../services/petitionIntakeService');
const fns = require('../lib/internal_functions');
const { CTA_FN_DENYLIST } = require('../services/ctaService');

/** names: { 'first|last': [ids] } — what the contact lookup finds. */
function stubDb({ names = {}, held = [], recent = [], clash = [], waiting = [] } = {}) {
  const writes = [];
  return { writes, query: async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT contact_id, contact_name FROM contacts/.test(s)) {
      return [(names[params.join('|')] || []).map((id) => ({ contact_id: id, contact_name: params.join(' ') }))];
    }
    if (/^SELECT DISTINCT/.test(s)) return [(/case_open_date/.test(s) ? recent : held).map((id) => ({ client_id: id }))];
    if (/FROM cases c LEFT JOIN case_relate cr ON cr/.test(s)) return [clash];
    if (/^SELECT c.case_id, c.case_type/.test(s)) return [waiting];
    if (/^SELECT case_relate_id/.test(s)) return [[]];
    if (/^(INSERT|UPDATE)/.test(s)) { writes.push([s, params]); return [{ insertId: 9, affectedRows: 1 }]; }
    throw new Error('unscripted query — ' + s);
  } };
}
const INPUT = { case_name: 'Martin Sample', case_number: '26-12345', chapter: '13', file_date: '12/10/2026' };
const WAITING = [{ case_id: 'CASE0001', case_type: 'Bankruptcy' }];
let createContact; let createCase; let advance;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  createContact = jest.spyOn(contactService, 'createContact').mockResolvedValue({ contact_id: 77 });
  createCase = jest.spyOn(caseService, 'createCase').mockResolvedValue({ case_id: 'NEW00001', custom_fields: {} });
  advance = jest.spyOn(pipelineService, 'advanceStage').mockResolvedValue({});
  jest.spyOn(domainEvents, 'emit').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('one client, one waiting case: stamped, advanced to filed, nothing to review', async () => {
  const db = stubDb({ names: { 'Martin|Sample': [5] }, waiting: WAITING });
  const { httpStatus, body } = await processPetition(db, INPUT);
  expect([httpStatus, body.action, body.case_id, body.review]).toEqual([200, 'stamped', 'CASE0001', []]);
  const [, params] = db.writes.find(([s]) => /^UPDATE cases/.test(s));
  expect(params).toEqual(['26-12345', 'Bankruptcy', 'Chapter 13', '13', '2026-12-10', 'CASE0001']);
  expect(advance).toHaveBeenCalledWith(db, 'CASE0001', 'filed', expect.any(Object));
});

test('two clients share the name and nothing tells them apart: refused, nothing written', async () => {
  for (const evidence of [{}, { recent: [5, 6] }, { held: [5, 6], recent: [5] }]) {
    const db = stubDb({ names: { 'Martin|Sample': [5, 6] }, waiting: WAITING, ...evidence });
    const { httpStatus, body } = await processPetition(db, INPUT);
    expect([httpStatus, body.action]).toEqual([409, 'ambiguous_primary']);
    expect(body.review.join()).toMatch(/contacts 5, 6/);
    expect(db.writes).toEqual([]);
  }
  expect(advance).not.toHaveBeenCalled();
});

test('two clients share the name, one has the open case: used, and flagged', async () => {
  const { body } = await processPetition(stubDb({ names: { 'Martin|Sample': [5, 6] }, recent: [6], waiting: WAITING }), INPUT);
  expect([body.action, body.contact_id, body.primary.status]).toEqual(['stamped', 6, 'matched_by_open_case']);
  expect(body.review).toHaveLength(1);
  expect(body.review[0]).toMatch(/Contact 6 was used/);
});

test('the same notice again: already filed, silent even when the name is shared', async () => {
  const db = stubDb({ names: { 'Martin|Sample': [5, 6] }, held: [6], clash: [{ case_id: 'CASE0001', client_id: 6 }] });
  const { body } = await processPetition(db, INPUT);
  expect([body.action, body.primary.status, body.review]).toEqual(['already_filed', 'matched_by_docket', []]);
});

test('the docket is on another client\'s case: refused and explained', async () => {
  const db = stubDb({ names: { 'Martin|Sample': [5] }, clash: [{ case_id: 'CASE0009', client_id: 8 }] });
  const { httpStatus, body } = await processPetition(db, INPUT);
  expect([httpStatus, body.action, db.writes]).toEqual([409, 'docket_collision', []]);
  expect(body.review[0]).toMatch(/CASE0009/);
});

test('an unknown client gets a contact and a case, and both are flagged', async () => {
  const { body } = await processPetition(stubDb(), INPUT);
  expect([body.action, body.case_id, body.review.length]).toEqual(['created', 'NEW00001', 2]);
  expect(createContact.mock.calls[0][1]).toMatchObject({ fname: 'Martin', lname: 'Sample' });
});

test('a company is one debtor, created as an organization', async () => {
  for (const name of ['Smith and Sons, LLC', 'SAMPLE PROPERTIES, INC.']) {
    createContact.mockClear();
    const { body } = await processPetition(stubDb(), { ...INPUT, case_name: name });
    expect(createContact).toHaveBeenCalledTimes(1);
    expect(createContact.mock.calls[0][1]).toMatchObject({ kind: 'org', org_name: name });
    expect(body.secondary).toEqual({ present: false });
  }
});

test('names that only look like companies stay people', async () => {
  for (const name of ['Marco Vinc', 'Ann Costco', 'Lincoln Falco']) {
    createContact.mockClear();
    await processPetition(stubDb(), { ...INPUT, case_name: name });
    expect(createContact.mock.calls[0][1].kind).toBeUndefined();
  }
});

test('a joint debtor nobody can pick out: the filing goes through, the link is flagged', async () => {
  const db = stubDb({ names: { 'Ann|Lee': [5], 'Bob|Lee': [6, 7] }, waiting: WAITING });
  const { httpStatus, body } = await processPetition(db, { ...INPUT, case_name: 'Ann Lee and Bob Lee' });
  expect([httpStatus, body.action, body.secondary.status]).toEqual([200, 'stamped', 'ambiguous']);
  expect(body.review).toEqual([expect.stringMatching(/"Bob Lee" \(contacts 6, 7\)/)]);
});

describe('intake_petition', () => {
  test('maps outcomes to workflow output; a refusal is not a throw', async () => {
    const ok = await fns.intake_petition(INPUT, stubDb({ names: { 'Martin|Sample': [5] }, waiting: WAITING }));
    expect(ok.output).toMatchObject({ action: 'stamped', case_id: 'CASE0001', contact_id: 5, needs_review: 'no', review_reason: '' });
    const no = await fns.intake_petition({ ...INPUT, case_name: undefined }, stubDb());
    expect(no.output).toMatchObject({ action: 'invalid', case_id: null, needs_review: 'yes', review_reason: 'case_name is required' });
  });
  test('a database failure throws, so the step\'s retries apply', async () => {
    await expect(fns.intake_petition(INPUT, { query: async () => { throw new Error('gone'); } })).rejects.toThrow('gone');
  });
  test('no public link may start it', () => expect(CTA_FN_DENYLIST).toContain('intake_petition'));
});

test('POST /api/intake/petition answers with the service\'s status and body; a crash is a plain 500', async () => {
  let db;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.intake.petition'));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const post = async (body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/intake/petition`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  try {
    db = stubDb({ names: { 'Martin|Sample': [5, 6] } });
    expect(await post(INPUT)).toEqual([409, expect.objectContaining({ status: 'error', action: 'ambiguous_primary' })]);
    expect(await post({})).toEqual([400, expect.objectContaining({ message: 'case_name is required' })]);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    db = { query: async () => { throw new Error('secret detail'); } };
    expect(await post(INPUT)).toEqual([500, { status: 'error', message: 'Failed to process petition' }]);
  } finally { await new Promise((r) => server.close(r)); }
});
