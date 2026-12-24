/**
 * A rule list for suites that schedule around closed days: a firm shut from
 * Friday evening to Saturday night and on Jewish holidays, with a quiet
 * Christmas. `useRules` serves it to lib/firmConfig as the setting's row.
 */
'use strict';
const { CALENDARS } = require('../../lib/closedDays');
const SHABBOS = { id: 'shabbos', name: 'Shabbos', effect: 'closed', when: { type: 'weekly', weekday: 6 }, eve: '18:00', end: '22:00' };
const YOM_TOV = { id: 'yom_tov', name: 'Yom Tov', effect: 'closed', when: { type: 'calendar', calendar: 'jewish', days: [...CALENDARS.jewish.groups['Yom Tov']] }, eve: '18:00', end: '22:00' };
const CHRISTMAS = { id: 'christmas', name: 'Christmas', effect: 'quiet', when: { type: 'yearly', month: 12, day: 25 } };

/** `value`: the row's text or a rule list; null = no row. Pass the suite's own firmConfig after a module reset. */
function useRules(value, firmConfig = require('../../lib/firmConfig')) {
  const text = value === null || typeof value === 'string' ? value : JSON.stringify(value);
  firmConfig._test({ resetCache: true, db: { query: async () => [text === null ? [] : [{ key: 'firm_closed_days', value: text }]] } });
}
/**
 * app_settings `firm_calendar_data` as services/closedDaysService.js writes it.
 * `suns` { date: 'HH:MM' }: a date left out has no sunset, which the real data
 * never lacks; the rule's own hours show there. `fill`: the sunset of every
 * date left out. holidays: [[date, title]].
 */
function calendarData({ from, to, suns = {}, fill = null, holidays = [] }) {
  const sunsets = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) sunsets.push(suns[new Date(t).toISOString().slice(0, 10)] || fill);
  return JSON.stringify({ from, to, zip: '48075', sunsets, holidays: { jewish: holidays } });
}
const clearRules = (firmConfig = require('../../lib/firmConfig')) => firmConfig._test({ db: null, resetCache: true });
module.exports = { SHABBOS, YOM_TOV, CHRISTMAS, FIRM: [SHABBOS, YOM_TOV, CHRISTMAS], useRules, clearRules, calendarData };
