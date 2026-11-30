// tests/intakeSingleName.test.js
//
/**
 * Single-name intake (2026-11-30): website submissions like "Sharron" (wf 27
 * exec 16447) and "Vishu" (13407) were refused by intakeContact's CREATE branch
 * ("Both firstName and lastName are required") and createContact, so they never
 * became leads.
 *
 * WHAT IS LOCKED
 *   - intakeContact creates a person from a first name alone (name string or
 *     explicit parts), passing lname ''.
 *   - No first name is still refused (invalid, nothing created).
 *   - contactService.createContact accepts a blank lname for a person and
 *     still refuses a blank fname.
 *
 * The derived names ("Sharron", not "Sharron " / ", Sharron") are the triggers'
 * job — tests/contactSingleNameMigrate.mysql.test.js.
 *
 * Run: npx jest tests/intakeSingleName.test.js
 */
'use strict';

jest.mock('../lib/domainEvents', () => ({ emit: jest.fn(), emitAfterCommit: jest.fn() }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const contactService = require('../services/contactService');
const intakeService = require('../services/intakeService');

const db = { query: jest.fn(async () => [{ insertId: 1 }]) };

describe('intakeContact CREATE with a first name only', () => {
  let create;
  beforeEach(() => {
    jest.spyOn(contactService, 'resolveContactsByValue').mockResolvedValue({ matches: [] });
    create = jest.spyOn(contactService, 'createContact').mockResolvedValue({ contact_id: 501, contact_name: 'Sharron' });
  });
  afterEach(() => jest.restoreAllMocks());

  test('name "Sharron" → created, lname blank', async () => {
    const r = await intakeService.intakeContact(db, { name: 'Sharron', email: 'sharron@example.test' });
    expect(r).toMatchObject({ outcome: 'created', contact_id: 501 });
    expect(create.mock.calls[0][1]).toMatchObject({ kind: 'person', fname: 'Sharron', mname: '', lname: '' });
  });

  test('explicit firstName with no lastName → created', async () => {
    const r = await intakeService.intakeContact(db, { firstName: 'Vishu', phone: '2485550123' });
    expect(r.outcome).toBe('created');
    expect(create.mock.calls[0][1]).toMatchObject({ fname: 'Vishu', lname: '' });
  });

  test('no first name → invalid, nothing created', async () => {
    const r = await intakeService.intakeContact(db, { lastName: 'Smith', email: 's@example.test' });
    expect(r).toEqual({ outcome: 'invalid', message: 'A first name is required to create a contact' });
    expect(create).not.toHaveBeenCalled();
  });
});

describe('contactService.createContact name gate', () => {
  test('a person with a blank lname gets past the gate; a blank fname does not', async () => {
    const reached = new Error('reached the INSERT');
    const fakeDb = {
      query: async () => { throw reached; },
      withTransaction: async () => { throw reached; },
    };
    await expect(contactService.createContact(fakeDb, { fname: 'Sharron', lname: '' })).rejects.not.toThrow(/requires/);
    await expect(contactService.createContact(fakeDb, { fname: '', lname: 'Smith' })).rejects.toThrow('createContact requires fname');
  });
});
