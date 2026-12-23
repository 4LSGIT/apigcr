// Five more quiet days (app_settings.firm_closed_days, lib/closedDays.js):
// New Year's Day, Memorial Day, July 4th, Labor Day and Thanksgiving. The
// office works; automated messages other than reminders wait for the next day.
// Data only: nothing deploys, and it takes effect within a minute.
// Paste into the main YisraCase window's DevTools console (superuser).
// Running it again changes nothing.
(async () => {
  const BASE = [
    { id: 'shabbos', name: 'Shabbos', effect: 'closed', when: { type: 'weekly', weekday: 6 }, eve: '18:00', end: '22:00' },
    { id: 'yom_tov', name: 'Yom Tov', effect: 'closed', when: { type: 'calendar', calendar: 'jewish', days: ['Rosh Hashana', 'Yom Kippur', 'Sukkot I', 'Sukkot II', 'Shmini Atzeret', 'Simchat Torah', 'Pesach I', 'Pesach II', 'Pesach VII', 'Pesach VIII', 'Shavuot I', 'Shavuot II'] }, eve: '18:00', end: '22:00' },
    { id: 'christmas', name: 'Christmas', effect: 'quiet', when: { type: 'yearly', month: 12, day: 25 } },
  ];
  const ADD = [
    { id: 'new_year', name: "New Year's Day", effect: 'quiet', when: { type: 'yearly', month: 1, day: 1 } },
    { id: 'memorial_day', name: 'Memorial Day', effect: 'quiet', when: { type: 'nth', month: 5, weekday: 1, nth: -1 } },
    { id: 'july_4', name: 'July 4th', effect: 'quiet', when: { type: 'yearly', month: 7, day: 4 } },
    { id: 'labor_day', name: 'Labor Day', effect: 'quiet', when: { type: 'nth', month: 9, weekday: 1, nth: 1 } },
    { id: 'thanksgiving', name: 'Thanksgiving', effect: 'quiet', when: { type: 'nth', month: 11, weekday: 4, nth: 4 } },
  ];
  const was = JSON.stringify(BASE);
  const text = JSON.stringify([...BASE, ...ADD]);
  const q = (s) => `'${s.replace(/'/g, "''")}'`;
  const sql = async (query, allowWrite = false) => (await apiSend('/admin/db/query', 'POST', { query, allowWrite })).rows;
  const read = () => sql("SELECT `value` FROM app_settings WHERE `key` = 'firm_closed_days'");
  try {
    const before = await read();
    if (before.length !== 1) throw new Error('the setting is missing');
    if (before[0].value !== text) {
      if (before[0].value !== was) throw new Error('the setting holds something else: ' + before[0].value);
      await sql(`UPDATE app_settings SET \`value\` = ${q(text)} WHERE \`key\` = 'firm_closed_days' AND \`value\` = ${q(was)}`, true);
    }
    const after = await read();
    if (after.length !== 1 || after[0].value !== text) throw new Error('read back something else: ' + JSON.stringify(after));
    console.log("GO — quiet days stored: Christmas, New Year's Day, Memorial Day, July 4th, Labor Day and Thanksgiving.");
  } catch (e) { console.log('NO-GO — paste this to Claude: ' + (e && e.message || e)); }
})();
