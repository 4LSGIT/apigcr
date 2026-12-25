/**
 * The shell's question when a person sends while the firm is closed: the real
 * apiSend and confirmSendWhileClosed of public/index.html, lifted into a vm;
 * only fetch and the dialog are fakes.
 */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const SHELL = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
// The dialog's time is in the firm's zone, through scripts.js's two readers (T8d-3); the shell loads that file.
const SCRIPTS = fs.readFileSync(path.join(__dirname, '../public/scripts.js'), 'utf8');
const ZONE_FNS = ['firmZone', 'firmZoneOpts'].map((n) => { const i = SCRIPTS.indexOf(`\nfunction ${n}(`); expect(i).toBeGreaterThan(0); return SCRIPTS.slice(i, SCRIPTS.indexOf('\n}\n', i) + 3); }).join('\n');
/** From `head` to the closing brace at its own indentation. */
function lift(head) {
  const i = SHELL.indexOf(head); expect(SHELL.split(head).length).toBe(2);
  const indent = SHELL.slice(SHELL.lastIndexOf('\n', i) + 1, i);
  return SHELL.slice(i, SHELL.indexOf(`\n${indent}}\n`, i) + indent.length + 2);
}
const CLOSED = { code: 'FIRM_CLOSED', closed_name: 'Shabbos', until: '2026-12-26T23:18:00Z', message: 'The firm is closed now' };
const res = (status, body) => ({ status, ok: status < 400, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } });

function shell(answer) {
  const sent = [], asked = [];
  const ctx = vm.createContext({
    console, URLSearchParams, setTimeout, Date, sent,
    window: { AUTH_STATE: { jwt: 'j' }, firmData: { firmTimezone: 'America/Detroit' } }, isJwtExpired: () => false, getSuElevToken: () => null, activeViewAs: () => null, loginBlocking: async () => {},
    Swal: { fire: async (o) => { asked.push(o); return { isConfirmed: answer }; } },
    fetch: async (url, o) => {
      sent.push({ url, body: o.body, yes: o.headers['X-Send-While-Closed'] });
      return /send/.test(url) && !o.headers['X-Send-While-Closed'] ? res(409, CLOSED) : /taken/.test(url) ? res(409, { message: 'taken' }) : res(200, { status: 'success' });
    },
  });
  vm.runInContext(`${ZONE_FNS}\n${lift('async function apiSend(')}\n${lift('function confirmSendWhileClosed(')}`, ctx);
  return { ctx, sent, asked, vars: () => vm.runInContext('let sendWhileClosedAsk = null;', ctx) };
}

test('asked once; a yes sends the same request, and the next one is not asked', async () => {
  const s = shell(true); s.vars();
  expect(await s.ctx.apiSend('/internal/sms/send', 'POST', { message: 'hi' })).toMatchObject({ status: 'success' });
  expect(s.sent).toEqual([{ url: '/internal/sms/send', body: '{"message":"hi"}', yes: undefined }, { url: '/internal/sms/send', body: '{"message":"hi"}', yes: '1' }]);
  expect(s.asked).toHaveLength(1);
  expect(s.asked[0].text).toBe('It is closed for Shabbos until Saturday 6:18 PM. Send this now anyway?');
  await s.ctx.apiSend('/internal/sms/send', 'POST', { message: 'two' });
  expect(s.sent).toHaveLength(3); expect(s.asked).toHaveLength(1);
});
test('a no sends nothing more, and the caller is told it was not sent', async () => {
  const s = shell(false); s.vars();
  await expect(s.ctx.apiSend('/internal/sms/send', 'POST', {})).rejects.toThrow();
  expect(s.sent).toHaveLength(1);
  await expect(s.ctx.apiSend('/internal/sms/send', 'POST', {})).rejects.toThrow();
  expect(s.asked).toHaveLength(2);
});
test('two sends at once share one question; another 409 asks nothing', async () => {
  const s = shell(true); s.vars();
  await Promise.all([s.ctx.apiSend('/internal/sms/send', 'POST', {}), s.ctx.apiSend('/api/mail/send', 'POST', {})]);
  expect(s.asked).toHaveLength(1);
  await expect(s.ctx.apiSend('/api/taken', 'POST', {})).rejects.toThrow();
  expect(s.asked).toHaveLength(1);
});
test('a time to send later: its own words, its own yes, and nothing remembered', async () => {
  const s = shell(true); s.vars();
  const f = s.ctx.fetch; s.ctx.fetch = async (u, o) => (o.headers['X-Send-While-Closed'] ? f(u, o) : (s.sent.push({ url: u }), res(409, { ...CLOSED, scheduled: true })));
  await s.ctx.apiSend('/api/mail/send/schedule', 'POST', {});
  expect(s.sent[1].yes).toBe('scheduled');
  expect(s.asked[0].text).toBe('At that time it is closed for Shabbos, until Saturday 6:18 PM. Send it then anyway?');
  await s.ctx.apiSend('/api/mail/send/schedule', 'POST', {});
  expect(s.asked).toHaveLength(2);
});
test('apiSend works before the shell has reached the line that sets the ten-minute mark', async () => {
  const s = shell(true);   // no vars()
  expect(await s.ctx.apiSend('/api/tasks')).toMatchObject({ status: 'success' });
});
