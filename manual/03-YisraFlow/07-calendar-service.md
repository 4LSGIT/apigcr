# 7 — Calendar Service

## For operators

The firm decides which days automated messages keep off. They are listed under **More → Availability Manager → The firm**, and scheduling, sending and the booking pages all follow that one list. A rule can be a weekday, the same date every year, a floating day ("the 4th Thursday of November"), holidays picked from a holiday calendar, or one-off dates. Each has one of two effects:

| | Closed | Quiet |
|---|---|---|
| The office | shut | works as usual |
| Follow-ups and other automated messages set for a business day | move to the next allowed day, at their own hour | the same |
| Appointment reminders | move earlier | go out on time |
| A message sent a few minutes after something happens (`open_delay`) | waits until the firm reopens | goes out |
| Task, event and follow-up digests | not sent | sent |

A closed day can be the whole day, midnight to midnight; run from before sunset the evening before until after sunset (how many minutes is set once, under the list); or have hours of its own. Sunset is worked out for the ZIP code in the firm's address. An empty list means open every day. If the setting is **missing or unreadable**, the last list that worked is used and IT is alerted; if there is none, automated messages wait and are tried again every ten minutes.

### What happens to a message while the firm is closed

The list is checked again at the moment anything is sent, whatever set the time.

| Message | Closed | Quiet |
|---|---|---|
| An answer to what someone just did: a login code, a password reset, a booking or cancellation confirmation | goes | goes |
| Something a staff member sends | goes, after a warning | goes |
| Appointment reminder (a sequence of type `pre_appt`, or a step timed before the appointment) | waits until the firm reopens; skipped if the appointment is over by then | goes |
| Other sequence messages | wait for the next allowed day, at the same hour | the same |
| Workflow messages, campaigns, everything else to clients | wait until the firm reopens | the same |
| Email or text to the firm's own staff | waits until the firm reopens | goes |
| An email set with **Send later** in Comms | asked about when it is set; waits if the day was closed afterwards | goes |
| A **critical** system alert | goes | goes |
| Other system alerts | collected, sent together after the firm reopens | go |

- When the firm reopens at night, "reopens" means the next morning (see the next section).
- What waited for a reopening goes out over its first ten minutes, not all at once. Each person has a fixed place in them, so two messages to one person keep their order.
- A workflow message that waited is judged again before it goes: the checks right before it (a condition, a lookup, "has this person called or texted?", a webhook that only reads) are asked again. A client who paid or answered over Shabbos is not written to. A step that does something, and custom code, is never run twice.
- A step can choose for itself with **When closed** (`when_closed`): `reopen`, `next_day`, `quiet` (fine on a quiet day), `skip`, or `send` (only for an instant answer). See [internal functions](05-internal-functions.md#communication-both-engines).
- A waiting sequence or workflow simply shows its next step at the later time. Any other held message is in **Scheduled Jobs** as "Held until the firm reopens" or "Held until morning"; delete it there to stop it. If the person opts out meanwhile, it is not sent.
- A closed rule over part of a quiet day: what is left of the day after the firm reopens is still quiet.
- **Not covered:** what leaves without the firm's own senders. A signature request a person sends through Zoho gets no warning; a webhook, hook target or custom code step that calls an outside service is not held; Google emails attendees itself when a calendar step asks it to.

### At night

From 9pm to 8am, on any day, an automated message to a client waits until the firm opens in the morning by its **Firm hours** (9am if it has none that day). That includes the text a few minutes after a booking, workflow messages and campaigns.

These go at any hour: an answer to what someone just did, anything a staff member sends, email or text to the firm's own staff, system alerts, and a reminder whose time is counted from the appointment ("2 hours before"). A step with **When closed** set to `send` goes too.

A sequence text that would wait past a reminder counted from the appointment is left out, so the reminder still goes: somebody who books at 10pm for 10am gets the "2 hours before" text at 8, not a welcome text at 9. The step shows as skipped, `firm_closed`.

Between 8am and opening time new messages go at once, so one from 8:30 can arrive before one held overnight.

"The firm's own staff" means the email and phone on a user's record, and the firm's own mailboxes. A staff member's other address counts as a client's.

The hours are set under **Firm hours**, or turned off there.

### Changing the days

Everyone who can open Availability Manager sees the list. Changing it needs permission to edit the firm's settings.

- **Firm hours**: when the firm opens and closes on an ordinary day. They decide when a message held overnight goes out. They do not limit bookings; each person's own hours do. The night hours are under them.
- **Closed & quiet days**: **Add day**, or **Edit** / **Remove** beside one. The window shows the next dates before you accept it.
- **The coming year**: every day as it will be with your changes. Click a day to see why it is closed or quiet, and its hours.
- **Holiday calendars**: turn one on to pick holidays from it. Its dates are looked up and kept two years ahead by themselves. The Jewish calendar has Yom Tov, Chol Hamoed, minor holidays, fast days and eves; pick only the ones the firm keeps. To close on some and be quiet on others, add them as two days.

Nothing changes until **Save**. The bar at the bottom says first how many days open or close. Appointments already booked stay booked. If someone else saved meanwhile, nothing of yours is stored; press **Undo changes** to see the list as it is now.

IT is told when a closed day is taken off the list or turned into a quiet one, when sunset times or holiday dates are missing, and when the firm's address moves to another ZIP code: open this page, change anything and save, and the sunset times are looked up for the new place.

If the outside calendar (hebcal.com) cannot be reached, a change that needs new dates is refused and nothing is saved.

This applies to the **business-day-aware timing types** (`next_business_day`, `business_days`, `before_appt`, `open_delay`) and to `business_deadline` in workflows. Two things to know:

- The day is chosen when a step is **scheduled**. Adding a rule does not move what is already waiting; a message that comes due on the new closed day is held then.
- Booking pages close with the list, from the moment it is saved. A closure over part of a day is a block on a person (**Each person** tab).

What the system does **not** do automatically: gate **recurring scheduled jobs** by this list. A recurring cron `0 9 * * 1-5` will fire at 9am every weekday, closed or not; only the messages it sends wait. To make a recurring job skip closed days, do the gate check inside the job's action:

```js
const { workday } = await calendarService.isWorkday(new Date().toISOString());
if (!workday) return { skipped: 'non-workday' };
```

When you need to pick a real datetime — e.g. setting a follow-up for "next Tuesday morning" — and want to be sure it lands on a workday, you can hit the test endpoint `POST /nextBusinessDay` to see what the service would pick.

---

## Technical reference

### Module: `services/calendarService.js`

The main functions:

```js
isWorkday(dateIso)                              // → { isShabbos, isHoliday, holidayName, closedName, workday, workdayIn, nextDay }
nextBusinessDay(fromDate, options)              // → Date (UTC)
prevBusinessDay(fromDate, attempts, options)    // → { scheduledAt, attemptUsed }
nextFriendlyTime(fromDate, offsetMs, options)   // → Date (UTC); "daytime-safe" offset
openStates(from, days)                          // → (moment) => { state: 'open'|'closed'|'quiet', name, until }
```

### The rules

`lib/closedDays.js` holds the shape, the validation and the expansion into dates. A rule:

```json
{ "id": "shabbos", "name": "Shabbos", "effect": "closed",
  "when": { "type": "weekly", "weekday": 6 }, "eve": "18:00", "end": "22:00" }
```

It is stored in `app_settings.firm_closed_days` and written only by `services/closedDaysService.js` `save()`, which rebuilds the booking closures (`firm_blocks`, source `rule`) in the same transaction.

| `when` | Fields |
|---|---|
| `weekly` | `weekday`, 0 = Sunday to 6 = Saturday |
| `yearly` | `month`, `day` |
| `nth` | `month`, `weekday`, `nth` 1 to 5, or -1 for the last |
| `calendar` | `calendar` (`"jewish"`), `days`: the holidays the firm keeps |
| `dates` | `from`, optional `to`, as `YYYY-MM-DD`; one stretch, so `eve` is the first day's and `end` the last's |

`eve` is the hour it begins the day before; without it the day starts at midnight. `end` is the hour the firm reopens; without it, the end of the day. A closed rule with either follows sunset instead (`shabbos_lead_min` before, `shabbos_end_min` after), and these hours serve only where no sunset is stored; `"fixed": true` makes them the hours. A business-day step never lands on the day itself, even after `end`. When two rules name one date, closed wins.

**Sunday** is an ordinary day unless a rule names it or the caller asks to skip it with `noSunday: true` (a sequence step's `timing.noSunday`, the `noSunday` param of `business_deadline`).

### Holiday data source — Hebcal

Holiday dates and sunset times come from [Hebcal](https://www.hebcal.com) and are stored about two years ahead in `app_settings.firm_calendar_data`, by a save and by the monthly job `generate_firm_blocks`. Scheduling and sending read them there, so nothing waits on Hebcal.

Past the stored dates Hebcal is asked, and its answer kept for six hours. If it does not answer, the call throws an error with code `CLOSED_DAYS_UNKNOWN`: a workflow step waits ten minutes and asks again, a sequence keeps the person enrolled and picks the step's time again every ten minutes, and a send is held the same way. It never means "open".

### Timezone handling

`timeOfDay` is interpreted in the requested timezone (default: `FIRM_TIMEZONE` env, which is `America/Detroit`). The returned `Date` is real UTC, ready to insert into `scheduled_jobs.scheduled_time` directly.

### `isWorkday(dateIso)`

```js
const r = await calendarService.isWorkday('2026-04-03T10:00:00');
// {
//   date:        '2026-04-03T10:00:00',
//   isShabbos:   false,
//   isHoliday:   true,
//   holidayName: 'Pesach VIII',
//   closedName:  'Pesach VIII',     // the rule or holiday that closes it
//   workday:     false,
//   workdayIn:   720,         // minutes until next workday opens (0 if already in one)
//   nextDay:     '2026-04-06T08:00:00.000Z'
// }
```

`isShabbos` means closed by a weekly rule and `isHoliday` closed by any other kind; a quiet day is a workday.

Used by:
- `GET /isWorkday` (no auth — used by other internal systems)
- Manual gate checks inside recurring jobs (see operator section above)
- Sequence engine when computing `before_appt` slots

### `nextBusinessDay(fromDate, options)`

```js
const utc = await calendarService.nextBusinessDay(new Date(), {
  timeOfDay:        '13:00',     // HH:MM in 24h, in `timezone` (default firm TZ)
  randomizeMinutes: 30,           // ±30 min jitter on the chosen time
  maxDaysAhead:     30,           // give up after this many days
  quiet:            true,         // step over quiet days too (the default)
  timezone:         'America/Detroit'
});
// → 2026-03-18T13:22:00.000Z
```

**Algorithm:**
1. Snapshot today as a candidate. If the current time is past `timeOfDay`, advance to tomorrow.
2. Loop forward up to `maxDaysAhead` days, skipping the firm's closed and quiet days (and Sundays with `noSunday`).
3. On a valid day, apply `timeOfDay` + `randomizeMinutes` jitter, return UTC.

If the loop exits without finding a valid day, throws.

### `prevBusinessDay(fromDate, attempts, options)`

Used by `before_appt` sequence timing. Walks an ordered list of "attempt rules" backward from a target appointment time. The first rule that produces a valid slot wins.

```js
// Attempt N hours before, with progressive fallbacks
const attempts = [
  { hoursBack: 24, sameTimeAsAnchor: false, timeOfDay: '10:00', randomizeMinutes: 30, minHoursBefore: 12 },
  { hoursBack: 48, sameTimeAsAnchor: false, timeOfDay: '10:00', randomizeMinutes: 30, minHoursBefore: 24 }
];
const result = await calendarService.prevBusinessDay(apptTime, attempts, {
  maxDaysBack: 14,
  timezone:    'America/Detroit'
});
// → { scheduledAt: Date (UTC), attemptUsed: 0 }
// or null if no attempt produced a valid slot
```

Each attempt rule:

| Field | Description |
|---|---|
| `hoursBack` | Initial offset before the anchor time |
| `sameTimeAsAnchor` | If true, use the anchor's time-of-day on the chosen business day |
| `timeOfDay` | If `sameTimeAsAnchor` is false, target this time-of-day |
| `randomizeMinutes` | ± jitter applied to the resulting time |
| `minHoursBefore` | Reject any slot less than N hours before the anchor — bounces to the next earlier business day |

`minHoursBefore` is the safeguard that prevents the engine from picking, say, "30 minutes before the appointment" when you asked for "24 hours before" but the 24-hour-prior moment is on a Saturday — it walks back further until it finds a Friday slot at least N hours out.

### `nextFriendlyTime(fromDate, offsetMs, options)`

A simpler, more focused helper than `nextBusinessDay` — for "send this in N minutes from now, unless N-minutes-from-now is rude (Friday evening or weekend), in which case roll forward to next Monday morning."

Used by `apptService.enrollApptReminderSequences` to pick the welcome-SMS time for `iss_intake` enrollments — 11 minutes after appt creation by default, but if the appt is booked Friday at 8pm or Saturday, the welcome shifts to Monday 9am.

```js
const sendAt = calendarService.nextFriendlyTime(new Date(), 11 * 60 * 1000, {
  timezone:      'America/Detroit',     // default: FIRM_TIMEZONE env
  friCutoffHour: 19,                     // Friday >= this hour rolls (default 19 = 7pm)
  fallbackTime:  '09:00'                 // H:MM applied on the rolled-to Monday (default 9am)
});
// On Wed at 2pm + 11 min  →  Wed at 2:11pm
// On Fri at 7pm + 11 min  →  Mon at 9:00am
// On Sat at 10am + 11 min →  Mon at 9:00am
```

**Differences from `nextBusinessDay`:**
- Holiday-unaware (doesn't call Hebcal). Yom Tov dates pass through unchanged. Acceptable for short-fuse welcome messages; if you need holiday-awareness, use `nextBusinessDay`.
- No business-day walk — it only knows about Friday-evening + weekend. Doesn't check Sundays as holidays.
- No jitter — caller specifies exact offset.

Returns a JS `Date` in UTC. Caller `.toISOString()` for trigger_data, etc.

### Random jitter (`randomizeMinutes`)

Symmetric: an integer between `-N` and `+N` is added to the computed time. Distribution is uniform over `[-N, +N]` minutes inclusive. Capped at `1440` (24 hours).

Why: spread out a batch of enrollments that would otherwise all fire at exactly `09:00:00` on the same morning. If 20 contacts are enrolled in a no-show sequence in the same hour, all of them firing at 9:00am on Monday would burst the SMS provider; with `randomizeMinutes: 30` they spread across 8:30–9:30 instead.

### Routes

| Route | Auth | Purpose |
|---|---|---|
| `GET /isWorkday?date=ISO` | none | Check if a specific datetime is in business hours |
| `POST /nextBusinessDay` | jwt | Test the next-business-day picker against arbitrary input |
| `POST /prevBusinessDay` | jwt | Test the prev-business-day picker against arbitrary input |

All return JSON. The `isWorkday` route is unauth'd because it's used by other internal systems that don't have a JWT context.

### Where it's called from

- `sequenceEngine.calculateStepTime()` for `next_business_day`, `business_days`, `before_appt` timing types
- `apptService.enrollApptReminderSequences()` for `iss_intake` welcome-time computation (via `nextFriendlyTime`)
- The three test/inspect routes above
- Manually via the gate-check pattern inside recurring scheduled jobs

### Common pitfalls

1. **Recurring scheduled jobs do NOT auto-skip holidays.** The cron is dumb. Add a workday gate inside the action.
2. **Shabbos timing crosses midnight in firm TZ.** A datetime of "Saturday 9pm Detroit time" is still in 4LSG's Shabbos in summer — the system treats it as a non-workday until 72 minutes after sunset (22:00 where no sunset is stored).
3. **Yom Tov dates shift each year.** Hebcal handles this. Testing locally with Hebcal blocked and no `firm_calendar_data`, scheduling fails with `CLOSED_DAYS_UNKNOWN`.
4. **`nextBusinessDay` is not idempotent under randomization.** Two calls with the same input but `randomizeMinutes > 0` return different times. Keep this in mind when comparing scheduled times.