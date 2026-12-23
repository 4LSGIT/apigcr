/**
 * A rule list for suites that schedule around closed days: a firm shut from
 * Friday evening to Saturday night and on Jewish holidays, with a quiet
 * Christmas. `useRules` serves it to lib/firmConfig as the setting's row.
 */
'use strict';
const { CALENDARS } = require('../../lib/closedDays');
const SHABBOS = { id: 'shabbos', name: 'Shabbos', effect: 'closed', when: { type: 'weekly', weekday: 6 }, eve: '18:00', end: '22:00' };
const YOM_TOV = { id: 'yom_tov', name: 'Yom Tov', effect: 'closed', when: { type: 'calendar', calendar: 'jewish', days: [...CALENDARS.jewish.days] }, eve: '18:00', end: '22:00' };
const CHRISTMAS = { id: 'christmas', name: 'Christmas', effect: 'quiet', when: { type: 'yearly', month: 12, day: 25 } };

/** `value`: the row's text or a rule list; null = no row. Pass the suite's own firmConfig after a module reset. */
function useRules(value, firmConfig = require('../../lib/firmConfig')) {
  const text = value === null || typeof value === 'string' ? value : JSON.stringify(value);
  firmConfig._test({ resetCache: true, db: { query: async () => [text === null ? [] : [{ key: 'firm_closed_days', value: text }]] } });
}
const clearRules = (firmConfig = require('../../lib/firmConfig')) => firmConfig._test({ db: null, resetCache: true });
module.exports = { SHABBOS, YOM_TOV, CHRISTMAS, FIRM: [SHABBOS, YOM_TOV, CHRISTMAS], useRules, clearRules };
