/**
 * tests/providerWorkingName.test.js
 *
 * The name a client sees for a provider is lib/staffName workingName — first +
 * last name as edited, else users.user_name — and never users.user_real_name,
 * which may hold a different name on purpose (Fred, 2026-12-23: a person who
 * works under another one). Here: the booking page's provider list
 * (GET /api/book/:slug/config, client_choice) and the Booking Views editor's
 * (GET /api/booking-views/providers). The manage page is
 * tests/brandsBr2.manage.test.js; the office's booking alert is
 * tests/apptService.providerCancelNotice.test.js.
 *
 * HARNESS: the real routers over a fake db that THROWS on an unknown statement
 * and returns only the columns a users statement selects
 * (tests/helpers/projectedRow.js): a query that drops a name column, or goes
 * back to user_real_name (which the fake rows carry), fails.
 *
 *   npx jest tests/providerWorkingName.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'provider-working-name-test-key'; // secret-scan: allow

const http = require('http');
const express = require('express');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { workingName, formalName } = require('../lib/staffName');
const { projectedRow } = require('./helpers/projectedRow');

// 23 works under another name than the stored one; 9 has no last name; 8 only a display name.
const USERS = {
  1: { user: 1, user_fname: 'Stuart', user_lname: 'Sandweiss', user_name: 'Stuart Sandweiss', user_real_name: 'Stuart Sandweiss', user_title: 'Mr.', does_appts: 1 },
  23: { user: 23, user_fname: 'Charlie', user_lname: 'Green', user_name: 'Charlie Green', user_real_name: 'Charlie Grunberger', user_title: null, does_appts: 1 },
  9: { user: 9, user_fname: 'Rena', user_lname: '', user_name: 'RG', user_real_name: 'Rena Other', user_title: null, does_appts: 1 },
  8: { user: 8, user_fname: null, user_lname: null, user_name: 'Front Desk', user_real_name: 'Someone Else', user_title: null, does_appts: 1 },
};

test('workingName: first + last as edited, else the display name; no title, no style, never user_real_name', () => {
  expect(workingName(USERS[23])).toBe('Charlie Green');
  expect(workingName(USERS[1])).toBe('Stuart Sandweiss');
  expect(formalName(USERS[1])).toBe('Mr. Sandweiss');                       // the title is formal_name's, not this
  expect(workingName({ ...USERS[1], user_pname: 'Stu', user_name_style: 'preferred' })).toBe('Stuart Sandweiss');
  expect(workingName(USERS[9])).toBe('Rena');
  expect(workingName(USERS[8])).toBe('Front Desk');
  expect(workingName({ user_fname: ' Mary\nAnn ', user_lname: 'Lee' })).toBe('Mary Ann Lee');
  for (const none of [null, undefined, {}, { user_real_name: 'Only This' }]) expect(workingName(none)).toBeNull();
});

const VIEW = Object.freeze({
  id: 5, slug: 'consult', active: 1, provider_mode: 'client_choice', provider_ids: [23, 1, 9, 8, 77],
  appt_type: 'Consultation', type_key: 'consultation', appt_length: 20, platform: 'telephone',
  buffer_min: 0, min_notice_min: 120, horizon_days: 30, granularity_min: 20, identity_mode: 'public',
  source_tag: null, collect_note: 0, confirm_template: null, confirm_sms: 0, confirm_email: 0, hook_id: null,
  title: 'Book', subtitle: null, accent_color: null,
  logo_url: null, logo_link_url: null, thankyou_html: null, redirect_url: null, page_windows: null,
  footer_html: null, brand_id: null,
});

let db; let server; let base;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/booking'));
  app.use(require('../routes/api.bookingViews'));
  server = http.createServer(app).listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; done(); });
});
afterAll((done) => { server.close(done); });

function makeDb() {
  const sql = [];
  return {
    sql,
    query: async (text, params = []) => {
      const flat = String(text).replace(/\s+/g, ' ').trim();
      sql.push(flat);
      if (flat === 'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1') return [params[0] === VIEW.slug ? [{ ...VIEW }] : []];
      if (/^SELECT user, weekday, DATE_FORMAT\(valid_from/.test(flat)) return [[]];
      if (/^SELECT user, .* FROM users WHERE user IN \(\?\)$/.test(flat)) {
        return [params[0].filter((id) => USERS[id]).map((id) => projectedRow(flat, { '': USERS[id] }))];
      }
      if (/^SELECT user, .* FROM users WHERE does_appts = 1 ORDER BY /.test(flat)) {
        return [Object.values(USERS).map((u) => projectedRow(flat, { '': u }))];
      }
      throw new Error('unscripted statement: ' + flat);
    },
  };
}

test('the booking page lists providers by the name they work under, in the view\'s order', async () => {
  db = makeDb();
  const res = await fetch(base + '/api/book/consult/config');
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.providers).toEqual([
    { id: 23, name: 'Charlie Green' }, { id: 1, name: 'Stuart Sandweiss' }, { id: 9, name: 'Rena' }, { id: 8, name: 'Front Desk' },
  ]);
  expect(JSON.stringify(body)).not.toMatch(/Grunberger|Rena Other|Someone Else/);
  expect(db.sql.filter((s) => / FROM users /.test(s))).toEqual(['SELECT user, user_fname, user_lname, user_name FROM users WHERE user IN (?)']);
});

test('the Booking Views editor lists them the same way', async () => {
  db = makeDb();
  const res = await fetch(base + '/api/booking-views/providers');
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.providers).toEqual([
    { id: 1, name: 'Stuart Sandweiss' }, { id: 8, name: 'Front Desk' }, { id: 9, name: 'Rena' }, { id: 23, name: 'Charlie Green' },
  ]);
  expect(db.sql[db.sql.length - 1]).toBe('SELECT user, user_fname, user_lname, user_name FROM users WHERE does_appts = 1 ORDER BY user_fname, user_lname, user_name, user');
});

// No file that shows a client a provider reads the stored full name.
test('no client-facing provider read selects user_real_name', () => {
  const fs = require('fs');
  const path = require('path');
  for (const f of ['routes/booking.js', 'routes/manage.js', 'routes/api.bookingViews.js', 'services/apptService.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const code = src.split('// lib/staffName: never user_real_name').join('');
    expect([f, (code.match(/\buser_real_name\b/g) || []).length]).toEqual([f, 0]);
    expect(src).toMatch(/workingName\(/);
  }
});
