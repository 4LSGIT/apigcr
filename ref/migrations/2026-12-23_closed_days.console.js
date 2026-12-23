// The firm's closed and quiet days (app_settings.firm_closed_days,
// lib/closedDays.js). Run BEFORE the code that reads it deploys: without the
// row that code refuses to schedule anything.
// Paste into the main YisraCase window's DevTools console (superuser).
// Running it again changes nothing.
(async () => {
  const RULES = [
    { id: 'shabbos', name: 'Shabbos', effect: 'closed', when: { type: 'weekly', weekday: 6 }, eve: '18:00', end: '22:00' },
    { id: 'yom_tov', name: 'Yom Tov', effect: 'closed', when: { type: 'calendar', calendar: 'jewish', days: ['Rosh Hashana', 'Yom Kippur', 'Sukkot I', 'Sukkot II', 'Shmini Atzeret', 'Simchat Torah', 'Pesach I', 'Pesach II', 'Pesach VII', 'Pesach VIII', 'Shavuot I', 'Shavuot II'] }, eve: '18:00', end: '22:00' },
    { id: 'christmas', name: 'Christmas', effect: 'quiet', when: { type: 'yearly', month: 12, day: 25 } },
  ];
  const text = JSON.stringify(RULES);
  const sql = async (query, allowWrite = false) => (await apiSend('/admin/db/query', 'POST', { query, allowWrite })).rows;
  const read = () => sql("SELECT `value` FROM app_settings WHERE `key` = 'firm_closed_days'");
  try {
    const before = await read();
    if (before.length && before[0].value !== text) throw new Error('the setting already holds something else: ' + before[0].value);
    if (!before.length) await sql(`INSERT INTO app_settings (\`key\`, \`value\`) VALUES ('firm_closed_days', '${text}')`, true);
    const after = await read();
    if (after.length !== 1 || after[0].value !== text) throw new Error('read back something else: ' + JSON.stringify(after));
    console.log('GO — closed days stored: Shabbos and Yom Tov closed, Christmas quiet. Next: land the code.');
  } catch (e) { console.log('NO-GO — paste this to Claude: ' + (e && e.message || e)); }
})();
