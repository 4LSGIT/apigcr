/**
 * hebcal.com for the closed-days editor's suites: holiday titles as it words
 * them, and a sunset for every date asked, at most 180 per request (it answers
 * 400 past that). `down` / `skip` make it fail or leave a date out.
 */
'use strict';
const { DateTime } = require('luxon');
// Its own answer for Nov 2026 to Dec 2029: the days of lib/closedDays.js CALENDARS and two that only look like them.
const HOLIDAYS = [
  ["2026-12-04","Chanukah: 1 Candle"], ["2026-12-05","Chanukah: 2 Candles"], ["2026-12-06","Chanukah: 3 Candles"], ["2026-12-07","Chanukah: 4 Candles"], ["2026-12-08","Chanukah: 5 Candles"], ["2026-12-09","Chanukah: 6 Candles"], ["2026-12-10","Chanukah: 7 Candles"], ["2026-12-11","Chanukah: 8 Candles"], ["2026-12-12","Chanukah: 8th Day"], ["2026-12-20","Asara B’Tevet"],
  ["2027-03-22","Ta’anit Esther"], ["2027-03-23","Purim"],
  ["2027-04-21","Erev Pesach"], ["2027-04-22","Pesach I"], ["2027-04-23","Pesach II"], ["2027-04-24","Pesach III (CH’’M)"], ["2027-04-25","Pesach IV (CH’’M)"], ["2027-04-26","Pesach V (CH’’M)"], ["2027-04-27","Pesach VI (CH’’M)"], ["2027-04-28","Pesach VII"], ["2027-04-29","Pesach VIII"],
  ["2027-06-11","Shavuot I"], ["2027-06-12","Shavuot II"],
  ["2027-07-22","Tzom Tammuz"],
  ["2027-08-12","Tish’a B’Av"],
  ["2027-09-03","Rosh Hashana LaBehemot"],
  ["2027-10-01","Erev Rosh Hashana"], ["2027-10-02","Rosh Hashana 5788"], ["2027-10-03","Rosh Hashana II"], ["2027-10-04","Tzom Gedaliah"], ["2027-10-10","Erev Yom Kippur"], ["2027-10-11","Yom Kippur"], ["2027-10-16","Sukkot I"], ["2027-10-17","Sukkot II"], ["2027-10-18","Sukkot III (CH’’M)"], ["2027-10-19","Sukkot IV (CH’’M)"], ["2027-10-20","Sukkot V (CH’’M)"], ["2027-10-21","Sukkot VI (CH’’M)"], ["2027-10-22","Sukkot VII (Hoshana Raba)"], ["2027-10-23","Shmini Atzeret"], ["2027-10-24","Simchat Torah"],
  ["2027-12-24","Chanukah: 1 Candle"], ["2027-12-25","Chanukah: 2 Candles"], ["2027-12-26","Chanukah: 3 Candles"], ["2027-12-27","Chanukah: 4 Candles"], ["2027-12-28","Chanukah: 5 Candles"], ["2027-12-29","Chanukah: 6 Candles"], ["2027-12-30","Chanukah: 7 Candles"], ["2027-12-31","Chanukah: 8 Candles"],
  ["2028-01-01","Chanukah: 8th Day"], ["2028-01-09","Asara B’Tevet"],
  ["2028-03-09","Ta’anit Esther"], ["2028-03-12","Purim"],
  ["2028-04-10","Erev Pesach"], ["2028-04-11","Pesach I"], ["2028-04-12","Pesach II"], ["2028-04-13","Pesach III (CH’’M)"], ["2028-04-14","Pesach IV (CH’’M)"], ["2028-04-15","Pesach V (CH’’M)"], ["2028-04-16","Pesach VI (CH’’M)"], ["2028-04-17","Pesach VII"], ["2028-04-18","Pesach VIII"],
  ["2028-05-31","Shavuot I"],
  ["2028-06-01","Shavuot II"],
  ["2028-07-11","Tzom Tammuz"],
  ["2028-08-01","Tish’a B’Av"], ["2028-08-23","Rosh Hashana LaBehemot"],
  ["2028-09-20","Erev Rosh Hashana"], ["2028-09-21","Rosh Hashana 5789"], ["2028-09-22","Rosh Hashana II"], ["2028-09-24","Tzom Gedaliah"], ["2028-09-29","Erev Yom Kippur"], ["2028-09-30","Yom Kippur"],
  ["2028-10-05","Sukkot I"], ["2028-10-06","Sukkot II"], ["2028-10-07","Sukkot III (CH’’M)"], ["2028-10-08","Sukkot IV (CH’’M)"], ["2028-10-09","Sukkot V (CH’’M)"], ["2028-10-10","Sukkot VI (CH’’M)"], ["2028-10-11","Sukkot VII (Hoshana Raba)"], ["2028-10-12","Shmini Atzeret"], ["2028-10-13","Simchat Torah"],
  ["2028-12-12","Chanukah: 1 Candle"], ["2028-12-13","Chanukah: 2 Candles"], ["2028-12-14","Chanukah: 3 Candles"], ["2028-12-15","Chanukah: 4 Candles"], ["2028-12-16","Chanukah: 5 Candles"], ["2028-12-17","Chanukah: 6 Candles"], ["2028-12-18","Chanukah: 7 Candles"], ["2028-12-19","Chanukah: 8 Candles"], ["2028-12-20","Chanukah: 8th Day"], ["2028-12-28","Asara B’Tevet"],
  ["2029-02-28","Ta’anit Esther"],
  ["2029-03-01","Purim"], ["2029-03-30","Erev Pesach"], ["2029-03-31","Pesach I"],
  ["2029-04-01","Pesach II"], ["2029-04-02","Pesach III (CH’’M)"], ["2029-04-03","Pesach IV (CH’’M)"], ["2029-04-04","Pesach V (CH’’M)"], ["2029-04-05","Pesach VI (CH’’M)"], ["2029-04-06","Pesach VII"], ["2029-04-07","Pesach VIII"],
  ["2029-05-20","Shavuot I"], ["2029-05-21","Shavuot II"],
  ["2029-07-01","Tzom Tammuz"], ["2029-07-22","Tish’a B’Av (observed)"],
  ["2029-08-12","Rosh Hashana LaBehemot"],
  ["2029-09-09","Erev Rosh Hashana"], ["2029-09-10","Rosh Hashana 5790"], ["2029-09-11","Rosh Hashana II"], ["2029-09-12","Tzom Gedaliah"], ["2029-09-18","Erev Yom Kippur"], ["2029-09-19","Yom Kippur"], ["2029-09-24","Sukkot I"], ["2029-09-25","Sukkot II"], ["2029-09-26","Sukkot III (CH’’M)"], ["2029-09-27","Sukkot IV (CH’’M)"], ["2029-09-28","Sukkot V (CH’’M)"], ["2029-09-29","Sukkot VI (CH’’M)"], ["2029-09-30","Sukkot VII (Hoshana Raba)"],
  ["2029-10-01","Shmini Atzeret"], ["2029-10-02","Simchat Torah"],
  ["2029-12-01","Chanukah: 1 Candle"], ["2029-12-02","Chanukah: 2 Candles"], ["2029-12-03","Chanukah: 3 Candles"], ["2029-12-04","Chanukah: 4 Candles"], ["2029-12-05","Chanukah: 5 Candles"], ["2029-12-06","Chanukah: 6 Candles"], ["2029-12-07","Chanukah: 7 Candles"], ["2029-12-08","Chanukah: 8 Candles"], ["2029-12-09","Chanukah: 8th Day"], ["2029-12-16","Asara B’Tevet"],
];
/** 17:00 in winter, 21:00 in summer, on the firm's clock. */
const sunset = (day) => (day.month >= 4 && day.month <= 9 ? '21:00' : '17:00');

function hebcalFake() {
  const st = { calls: [], down: false, skip: null, holidays: HOLIDAYS };
  st.fetch = async (url) => {
    st.calls.push(String(url));
    if (st.down) throw new Error('offline');
    const u = new URL(url), start = u.searchParams.get('start'), end = u.searchParams.get('end');
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (u.pathname === '/hebcal') return ok({ items: st.holidays.filter(([d]) => d >= start && d <= end).map(([date, title]) => ({ date, title, category: 'holiday' })) });
    if (u.pathname !== '/zmanim' || !/^\d{5}$/.test(u.searchParams.get('zip'))) return { ok: false, status: 400, json: async () => ({}) };
    const times = {};
    let n = 0;
    for (let d = DateTime.fromISO(start, { zone: 'America/Detroit' }); d.toISODate() <= end; d = d.plus({ days: 1 })) {
      if (++n > 180) return { ok: false, status: 400, json: async () => ({}) };
      if (d.toISODate() !== st.skip) times[d.toISODate()] = DateTime.fromISO(`${d.toISODate()}T${sunset(d)}`, { zone: 'America/Detroit' }).toISO({ suppressMilliseconds: true });
    }
    return ok({ times: { sunset: n === 1 ? times[start] : times } });
  };
  return st;
}
module.exports = { hebcalFake };
