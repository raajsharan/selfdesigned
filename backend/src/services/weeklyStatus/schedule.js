// The weekly slot arithmetic of the Weekly Status Report. Pure: it takes the clock as an argument and never reads the database.
//
// A slot is "this weekday at this hour" in the SERVER's local time zone (Date#getDay / the local-time Date constructor), so it follows daylight saving time by itself:
// Wednesday 17:00 stays Wednesday 17:00 on the wall clock when the clocks change. The day of a slot ("the week date") is the local calendar date of that moment.
const { CATCH_UP_MS } = require('./constants');

const pad = (n) => String(n).padStart(2, '0');

/** The local calendar date of a moment as "YYYY-MM-DD". */
function localDateString(d) {
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function checkArgs(now, day, hour) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError('now must be a valid Date');
  if (!Number.isInteger(day) || day < 0 || day > 6) throw new RangeError('day must be an integer from 0 (Sunday) to 6 (Saturday)');
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new RangeError('hour must be an integer from 0 to 23');
}

/** The slot of the week that `now` is in: this weekday at this hour, counted back from today to the most recent such weekday (today included). */
function thisWeeksSlot(now, day, hour) {
  const back = (now.getDay() - day + 7) % 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, hour, 0, 0, 0);   // the constructor rolls a negative / past-the-end day over into the previous month or year
}

/** The most recent slot at or before `now` (exactly at the slot counts). */
function lastSlot(now, day, hour) {
  checkArgs(now, day, hour);
  const s = thisWeeksSlot(now, day, hour);
  return s.getTime() <= now.getTime() ? s : new Date(s.getFullYear(), s.getMonth(), s.getDate() - 7, hour, 0, 0, 0);
}

/** The first slot strictly after `now`. */
function nextSlot(now, day, hour) {
  checkArgs(now, day, hour);
  const s = thisWeeksSlot(now, day, hour);
  return s.getTime() > now.getTime() ? s : new Date(s.getFullYear(), s.getMonth(), s.getDate() + 7, hour, 0, 0, 0);
}

/**
 * What the scheduler should do at `now`:
 *   { slot, week_date, age_ms, due } where `due` is true when the most recent slot is at most `catchUpMs` (24 hours) old.
 * A slot older than that is never saved late (no backdating): a fresh install on a Friday does not invent Wednesday's report, and a server that was off for a week does not
 * save an old week. Whether a snapshot of that date already exists is for the caller to check (and for the unique week_date to enforce).
 */
function dueSlot(now, day, hour, catchUpMs = CATCH_UP_MS) {
  const slot = lastSlot(now, day, hour);
  const age = now.getTime() - slot.getTime();
  return { slot, week_date: localDateString(slot), age_ms: age, due: age >= 0 && age <= catchUpMs };
}

module.exports = { localDateString, lastSlot, nextSlot, dueSlot };
