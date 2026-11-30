import { isUsEquityTradingDay } from '../domain/tradingCalendar';

export type UsEquityMarketSession = 'PRE' | 'REGULAR' | 'POST' | 'OVERNIGHT' | 'CLOSED';

const OVERNIGHT_SESSION_START_DATE = '2026-12-06';
const OVERNIGHT_START_MINUTES = 21 * 60;
const OVERNIGHT_END_MINUTES = 4 * 60;

function newYorkParts(date: Date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value || '';
  return {
    year: Number(value('year')),
    month: Number(value('month')),
    day: Number(value('day')),
    weekday: value('weekday'),
    hour: Number(value('hour')),
    minute: Number(value('minute'))
  };
}

function marketDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function addCalendarDays(date: Date, days: number): Date {
  const result = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  result.setDate(result.getDate() + days);
  return result;
}

function isOvernightSessionEnabled(sessionStartDate: Date): boolean {
  return marketDateKey(sessionStartDate) >= OVERNIGHT_SESSION_START_DATE;
}

function getNextTradingDateAfter(date: Date): Date {
  let candidate = addCalendarDays(date, 1);
  while (!isUsEquityTradingDay(candidate)) {
    candidate = addCalendarDays(candidate, 1);
  }
  return candidate;
}

function getDateAtNewYorkTime(year: number, month: number, day: number, minutesAfterMidnight: number): Date {
  const hours = Math.floor(minutesAfterMidnight / 60);
  const minutes = minutesAfterMidnight % 60;
  const targetUtc = Date.UTC(year, month - 1, day, hours, minutes);
  const result = new Date(targetUtc);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const observed = newYorkParts(result);
    const observedUtc = Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute);
    const correction = targetUtc - observedUtc;
    if (correction === 0) break;
    result.setTime(result.getTime() + correction);
  }

  return result;
}

function getRegularCloseMinutes(year: number, month: number, day: number): number {
  return isEarlyCloseDay(year, month, day) ? 13 * 60 : 16 * 60;
}

function isEarlyCloseDay(year: number, month: number, day: number): boolean {
  const date = new Date(year, month - 1, day);
  if (month === 11) {
    const thanksgiving = new Date(year, 10, 1);
    thanksgiving.setDate(1 + (4 - thanksgiving.getDay() + 7) % 7 + 3 * 7);
    const fridayAfter = new Date(thanksgiving);
    fridayAfter.setDate(fridayAfter.getDate() + 1);
    if (date.getTime() === fridayAfter.getTime()) return true;
  }
  if (month === 12 && day === 24) return true;
  if (month === 7) {
    // Early close on the final trading session before Independence Day,
    // including years when the observed holiday moves the close to July 1 or 2.
    const julyFourth = new Date(year, 6, 4);
    const previousTradingDay = new Date(julyFourth);
    do {
      previousTradingDay.setDate(previousTradingDay.getDate() - 1);
    } while (!isUsEquityTradingDay(previousTradingDay));
    if (date.getTime() === previousTradingDay.getTime()) return true;
  }
  return false;
}

/**
 * Resolve the broad US-equities fallback session in New York time.
 * Starting December 6, 2026, the overnight phase is 21:00-04:00 ET on
 * eligible Sunday-through-Thursday nights and belongs to the following
 * trading date. The one-hour 20:00-21:00 ET pause remains closed.
 */
export function getUsEquityMarketSession(date = new Date()): UsEquityMarketSession {
  const parts = newYorkParts(date);
  const localDate = new Date(parts.year, parts.month - 1, parts.day);
  const minutes = parts.hour * 60 + parts.minute;

  // The after-midnight portion belongs to the same valid trade date.
  if (
    minutes < OVERNIGHT_END_MINUTES &&
    isUsEquityTradingDay(localDate) &&
    isOvernightSessionEnabled(addCalendarDays(localDate, -1))
  ) {
    return 'OVERNIGHT';
  }

  // The evening session starts on the calendar date before its trade date,
  // including Sunday evenings and evenings immediately after a full-market holiday.
  if (
    minutes >= OVERNIGHT_START_MINUTES &&
    isUsEquityTradingDay(addCalendarDays(localDate, 1)) &&
    isOvernightSessionEnabled(localDate)
  ) {
    return 'OVERNIGHT';
  }

  if (!isUsEquityTradingDay(localDate)) return 'CLOSED';

  const regularClose = getRegularCloseMinutes(parts.year, parts.month, parts.day);
  const postClose = regularClose + 4 * 60;
  if (minutes >= 4 * 60 && minutes < 9 * 60 + 30) return 'PRE';
  if (minutes >= 9 * 60 + 30 && minutes < regularClose) return 'REGULAR';
  if (minutes >= regularClose && minutes < postClose) return 'POST';

  return 'CLOSED';
}

/** Returns the scheduled start of the next phase for the supplied session state. */
export function getUsEquityNextTransitionAt(session: UsEquityMarketSession, date = new Date()): Date {
  const parts = newYorkParts(date);
  const localDate = new Date(parts.year, parts.month - 1, parts.day);
  const minutes = parts.hour * 60 + parts.minute;

  if (session === 'CLOSED') {
    // Retain the old 04:00 premarket before the rollout starts.
    if (isUsEquityTradingDay(localDate) && minutes < OVERNIGHT_END_MINUTES) {
      return getDateAtNewYorkTime(parts.year, parts.month, parts.day, OVERNIGHT_END_MINUTES);
    }

    const nextTradingDate = getNextTradingDateAfter(localDate);
    const overnightStartDate = addCalendarDays(nextTradingDate, -1);
    if (isOvernightSessionEnabled(overnightStartDate)) {
      const nextOvernightStart = getDateAtNewYorkTime(
        overnightStartDate.getFullYear(),
        overnightStartDate.getMonth() + 1,
        overnightStartDate.getDate(),
        OVERNIGHT_START_MINUTES
      );
      // A caller may supply CLOSED while the calendar is already in the
      // overnight phase. Never return a transition that is in the past.
      if (nextOvernightStart.getTime() > date.getTime()) return nextOvernightStart;

      const followingTradingDate = getNextTradingDateAfter(nextTradingDate);
      const followingStartDate = addCalendarDays(followingTradingDate, -1);
      return getDateAtNewYorkTime(
        followingStartDate.getFullYear(),
        followingStartDate.getMonth() + 1,
        followingStartDate.getDate(),
        OVERNIGHT_START_MINUTES
      );
    }

    return getDateAtNewYorkTime(
      nextTradingDate.getFullYear(),
      nextTradingDate.getMonth() + 1,
      nextTradingDate.getDate(),
      OVERNIGHT_END_MINUTES
    );
  }

  if (session === 'OVERNIGHT') {
    const tradeDate = minutes >= OVERNIGHT_START_MINUTES
      ? addCalendarDays(localDate, 1)
      : localDate;
    return getDateAtNewYorkTime(
      tradeDate.getFullYear(),
      tradeDate.getMonth() + 1,
      tradeDate.getDate(),
      OVERNIGHT_END_MINUTES
    );
  }

  const regularClose = getRegularCloseMinutes(parts.year, parts.month, parts.day);
  const transitionMinutes = session === 'PRE'
    ? 9 * 60 + 30
    : session === 'REGULAR'
      ? regularClose
      : regularClose + 4 * 60;
  return getDateAtNewYorkTime(parts.year, parts.month, parts.day, transitionMinutes);
}

/** Stable identity for a market session, including one continuous closed interval. */
export function getUsEquityMarketSessionKey(date = new Date()): string {
  const parts = newYorkParts(date);
  const localDate = new Date(parts.year, parts.month - 1, parts.day);
  const minutes = parts.hour * 60 + parts.minute;
  const session = getUsEquityMarketSession(date);

  if (session === 'OVERNIGHT') {
    const tradeDate = minutes >= OVERNIGHT_START_MINUTES
      ? addCalendarDays(localDate, 1)
      : localDate;
    return `${marketDateKey(tradeDate)}:OVERNIGHT`;
  }
  if (session !== 'CLOSED') return `${marketDateKey(localDate)}:${session}`;

  const nextSessionDate = isUsEquityTradingDay(localDate) && minutes < OVERNIGHT_END_MINUTES
    ? localDate
    : getNextTradingDateAfter(localDate);
  return `${marketDateKey(nextSessionDate)}:CLOSED`;
}
