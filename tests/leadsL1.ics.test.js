// tests/leadsL1.ics.test.js
//
/**
 * lib/apptIcs.js — the "Add to calendar" file and link (leads L1).
 *
 *   - appt_date is firm-local naive: the file carries UTC instants, right on
 *     both sides of a clock change and in a zone east of UTC
 *   - text is escaped per RFC 5545 (a staff-authored title cannot start a new
 *     property), lines end in CRLF and fold at 75 OCTETS, never inside a
 *     UTF-8 sequence
 *   - the UID is stable for the same seed
 *   - no event is made from a start, zone or length that is not one
 *   - the file is answered as text/calendar, nosniff, an attachment
 *
 * Pure: no database, no network. The zones here are test inputs — the module
 * names none (tests/firmZone.sweep.test.js).
 *
 * Mutation-checked by jest's exit code (leads L1 report).
 *
 * Run: npx jest tests/leadsL1.ics.test.js
 */
'use strict';

const apptIcs = require('../lib/apptIcs');

const NOW = new Date('2026-12-28T15:04:05.000Z');
const BASE = { uid: 'abc123', start: '2027-01-15 14:30', lengthMin: 30, zone: 'America/Detroit', summary: 'Consultation', now: NOW };
/** The file's logical lines: CRLF split, folds undone. */
const unfolded = (text) => text.replace(/\r\n /g, '').split('\r\n');
const prop = (text, name) => unfolded(text).filter((l) => l.startsWith(name + ':')).map((l) => l.slice(name.length + 1));

describe('the instants — firm-local naive in, UTC out', () => {
  test.each([
    ['winter in Detroit (UTC−5)', '2027-01-15 14:30', 30, 'America/Detroit', '20270115T193000Z', '20270115T200000Z'],
    ['summer in Detroit (UTC−4)', '2027-07-15 14:30', 30, 'America/Detroit', '20270715T183000Z', '20270715T190000Z'],
    ['the day the clocks go forward, after the change', '2027-03-14 09:00', 60, 'America/Detroit', '20270314T130000Z', '20270314T140000Z'],
    ['the day before the clocks go forward', '2027-03-13 09:00', 60, 'America/Detroit', '20270313T140000Z', '20270313T150000Z'],
    ['late evening: the UTC day is the next one', '2027-01-15 22:45', 45, 'America/Detroit', '20270116T034500Z', '20270116T043000Z'],
    ['a firm east of UTC: the UTC day is the one before', '2027-01-15 01:00', 20, 'Asia/Jerusalem', '20270114T230000Z', '20270114T232000Z'],
    ['Pacific', '2027-01-15 14:30', 30, 'America/Los_Angeles', '20270115T223000Z', '20270115T230000Z'],
  ])('%s', (_n, start, lengthMin, zone, startUtc, endUtc) => {
    expect(apptIcs.event({ start, lengthMin, zone })).toEqual({ startUtc, endUtc });
    const text = apptIcs.build({ ...BASE, start, lengthMin, zone });
    expect([prop(text, 'DTSTART'), prop(text, 'DTEND')]).toEqual([[startUtc], [endUtc]]);
  });

  test('no event from a start, zone or length that is not one — null, never a guess', () => {
    const bad = [
      { start: '2027-01-15T14:30' }, { start: '2027-01-15 14:30:00' }, { start: '2027-13-40 14:30' }, { start: '2027-01-15 25:00' },
      { start: ['2027-01-15 14:30'] }, { start: 20270115 }, { start: null }, { start: '' },
      { zone: '' }, { zone: null }, { zone: 'Mars/Phobos' }, { zone: 5 },
      { lengthMin: 0 }, { lengthMin: -30 }, { lengthMin: 1441 }, { lengthMin: 12.5 }, { lengthMin: null }, { lengthMin: 'abc' },
    ];
    for (const b of bad) {
      expect([JSON.stringify(b), apptIcs.event({ ...BASE, ...b })]).toEqual([JSON.stringify(b), null]);
      expect([JSON.stringify(b), apptIcs.build({ ...BASE, ...b })]).toEqual([JSON.stringify(b), null]);
      expect([JSON.stringify(b), apptIcs.googleUrl({ ...BASE, ...b })]).toEqual([JSON.stringify(b), null]);
    }
    expect(apptIcs.build({ ...BASE, uid: '' })).toBeNull();
    expect(apptIcs.build()).toBeNull();
  });
});

describe('the file', () => {
  test('one event, in order, every line ending in CRLF and nothing after the last', () => {
    const text = apptIcs.build({ ...BASE, description: 'With Stuart', location: 'Phone call', url: 'https://firm.example/m/AAAAAAAAAAAAAAAAAAAAAA' });
    expect(text.split('\r\n')).toEqual([
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//YisraCase//Appointments//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'BEGIN:VEVENT', 'UID:abc123', 'DTSTAMP:20261228T150405Z', 'DTSTART:20270115T193000Z', 'DTEND:20270115T200000Z',
      'SUMMARY:Consultation', 'DESCRIPTION:With Stuart', 'LOCATION:Phone call', 'URL:https://firm.example/m/AAAAAAAAAAAAAAAAAAAAAA',
      'END:VEVENT', 'END:VCALENDAR', '',
    ]);
    expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);   // no bare CR or LF anywhere
  });

  test('nothing about a person: no attendee, organizer or contact property exists to fill', () => {
    const text = apptIcs.build({ ...BASE, description: 'With Stuart', location: 'Zoom' });
    expect(unfolded(text).map((l) => l.split(/[:;]/)[0])).toEqual([
      'BEGIN', 'VERSION', 'PRODID', 'CALSCALE', 'METHOD', 'BEGIN', 'UID', 'DTSTAMP', 'DTSTART', 'DTEND', 'SUMMARY', 'DESCRIPTION', 'LOCATION', 'END', 'END', '']);
  });

  test('optional parts are left out when blank; a blank summary is "Appointment"', () => {
    const text = apptIcs.build({ ...BASE, summary: '  ', description: '', location: null, url: undefined });
    expect(prop(text, 'SUMMARY')).toEqual(['Appointment']);
    for (const name of ['DESCRIPTION', 'LOCATION', 'URL']) expect([name, prop(text, name)]).toEqual([name, []]);
  });

  test('text is escaped: backslash, semicolon, comma and newline — and a title cannot start a property', () => {
    expect(apptIcs.escapeText('a\\b;c,d\ne\r\nf\rg')).toBe('a\\\\b\\;c\\,d\\ne\\nf\\ng');
    const evil = 'Consult\r\nATTENDEE:mailto:x@evil.example\nDTSTART:19990101T000000Z';
    const text = apptIcs.build({ ...BASE, summary: evil, description: evil, location: evil });
    const names = unfolded(text).map((l) => l.split(':')[0]);
    expect(names.filter((n) => n === 'ATTENDEE')).toEqual([]);
    expect(names.filter((n) => n === 'DTSTART')).toHaveLength(1);
    expect(prop(text, 'DTSTART')).toEqual(['20270115T193000Z']);
    expect(prop(text, 'SUMMARY')).toEqual(['Consult\\nATTENDEE:mailto:x@evil.example\\nDTSTART:19990101T000000Z']);
    // other control characters are dropped, a tab included
    expect(apptIcs.escapeText('a\u0000b\u0007c\td\u007Fe')).toBe('abcde');
  });

  test('a URL is written only when it is plain http(s): nothing that could end the line', () => {
    for (const bad of ['javascript:alert(1)', 'https://x.example/a b', 'https://x.example/a\r\nATTENDEE:x', 'https://x.example/a\n', 'https://x.example/a\r', 'https://x.example/"q"', 'ftp://x.example/', '', null, 5, ['https://x.example/']]) {
      expect([JSON.stringify(bad), prop(apptIcs.build({ ...BASE, url: bad }), 'URL')]).toEqual([JSON.stringify(bad), []]);
    }
    expect(prop(apptIcs.build({ ...BASE, url: 'http://localhost:8080/m/abc' }), 'URL')).toEqual(['http://localhost:8080/m/abc']);
  });

  test('lines fold at 75 OCTETS, a continuation starts with one space, and unfolding gives the text back', () => {
    const long = 'Mediation — ' + 'é'.repeat(60) + ' ' + '日本語'.repeat(30) + ' ' + 'x'.repeat(200) + ' 😀'.repeat(20);
    const text = apptIcs.build({ ...BASE, summary: long, description: long });
    const physical = text.split('\r\n');
    for (const l of physical) expect([l, Buffer.byteLength(l, 'utf8') <= 75]).toEqual([l, true]);
    expect(physical.filter((l) => l.startsWith(' ')).length).toBeGreaterThan(8);
    // no line was cut inside a character: every physical line is valid UTF-8 on its own
    for (const l of physical) expect(Buffer.from(l, 'utf8').toString('utf8')).toBe(l);
    expect(text).not.toContain('\uFFFD');
    expect(prop(text, 'SUMMARY')).toEqual([long]);
    // a line of exactly 75 octets is not folded; one of 76 is
    expect(apptIcs.fold('S:' + 'a'.repeat(73))).toBe('S:' + 'a'.repeat(73));
    expect(apptIcs.fold('S:' + 'a'.repeat(74))).toBe('S:' + 'a'.repeat(73) + '\r\n a');
    // the continuation's own space counts toward its 75
    const folded = apptIcs.fold('S:' + 'a'.repeat(73 + 74 + 1)).split('\r\n');
    expect(folded.map((l) => l.length)).toEqual([75, 75, 2]);
  });
});

describe('the UID', () => {
  test('stable for the same seed, different for another, opaque', () => {
    const a = apptIcs.uidFor('view:5|2027-01-15 14:30');
    expect(a).toBe(apptIcs.uidFor('view:5|2027-01-15 14:30'));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(apptIcs.uidFor('view:5|2027-01-15 14:45')).not.toBe(a);
    expect(apptIcs.uidFor('token:AAAAAAAAAAAAAAAAAAAAAA')).not.toContain('AAAA');
  });
});

describe('the Google Calendar link', () => {
  test('the same instants, the text encoded as a query', () => {
    const u = new URL(apptIcs.googleUrl({ ...BASE, summary: 'Consult & plan — "A/B"', description: 'With Stuart', location: 'Phone call' }));
    expect(u.origin + u.pathname).toBe('https://calendar.google.com/calendar/render');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      action: 'TEMPLATE', text: 'Consult & plan — "A/B"', dates: '20270115T193000Z/20270115T200000Z', details: 'With Stuart', location: 'Phone call' });
  });
  test('blank optional parts are left off', () => {
    expect([...new URL(apptIcs.googleUrl({ ...BASE, description: ' ', location: '' })).searchParams.keys()]).toEqual(['action', 'text', 'dates']);
  });
});

describe('send — the answer', () => {
  test('text/calendar of OUR choosing, nosniff, an attachment with a fixed name, never cached', () => {
    const headers = {};
    const res = { setHeader: (k, v) => { headers[k] = v; }, status(c) { this.code = c; return this; }, end(b) { this.body = b; } };
    const text = apptIcs.build({ ...BASE, summary: 'Médiation' });
    apptIcs.send(res, text);
    expect(headers).toEqual({
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="appointment.ics"',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Content-Length': String(Buffer.byteLength(text, 'utf8')),
    });
    expect([res.code, res.body.toString('utf8')]).toEqual([200, text]);
  });
});

test('platformLabel: the three platforms as the client\'s pages word them, nothing for anything else', () => {
  expect(['telephone', 'Zoom', 'in-person', 'other', null, undefined].map(apptIcs.platformLabel)).toEqual(['Phone call', 'Zoom', 'In person', '', '', '']);
});
