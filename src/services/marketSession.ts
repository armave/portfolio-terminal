import { isUsEquityTradingDay } from '../domain/tradingCalendar';
import { getDateTimeFormatter } from '../utils/intlFormatters';

export type UsEquityMarketSession = 'PRE' | 'REGULAR' | 'POST' | 'OVERNIGHT' | 'CLOSED';

const OVERNIGHT_SESSION_START_DATE = '2026-12-06';
const OVERNIGHT_START_MINUTES = 21 * 60;
const OVERNIGHT_END_MINUTES = 4 * 60;

function newYorkParts(date: Date) {
  const parts = getDateTimeFormatter('en-US', {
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

/** Calendar dates are stored at UTC noon so their identity survives every host timezone. */
function calendarDate(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function marketDateKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function addCalendarDays(date: Date, days: number): Date {
  return new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + days,
    12
  ));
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
  const date = calendarDate(year, month, day);
  if (month === 11) {
    const thanksgiving = calendarDate(year, 11, 1);
    thanksgiving.setUTCDate(1 + (4 - thanksgiving.getUTCDay() + 7) % 7 + 3 * 7);
    const fridayAfter = new Date(thanksgiving);
    fridayAfter.setUTCDate(fridayAfter.getUTCDate() + 1);
    if (date.getTime() === fridayAfter.getTime()) return true;
  }
  if (month === 12 && day === 24) return true;
  if (month === 7) {
    // Early close on the final trading session before Independence Day,
    // including years when the observed holiday moves the close to July 1 or 2.
    const julyFourth = calendarDate(year, 7, 4);
    const previousTradingDay = new Date(julyFourth);
    do {
      previousTradingDay.setUTCDate(previousTradingDay.getUTCDate() - 1);
    } while (!isUsEquityTradingDay(previousTradingDay));
    if (date.getTime() === previousTradingDay.getTime()) return true;
  }
  return false;
}

/**
 * Resolve the broad local US-equities session in New York time.
 * The generic 21:00-04:00 overnight window supports quote-refresh request
 * gating and a broad status display only; it does not establish broker/venue
 * order eligibility or Market Depth availability. The one-hour 20:00-21:00 ET
 * pause remains closed.
 */
export function getUsEquityMarketSession(date = new Date()): UsEquityMarketSession {
  const parts = newYorkParts(date);
  const localDate = calendarDate(parts.year, parts.month, parts.day);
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
  const localDate = calendarDate(parts.year, parts.month, parts.day);
  const minutes = parts.hour * 60 + parts.minute;

  if (session === 'CLOSED') {
    // Market-status fallback is deliberately conservative: CLOSED transitions
    // only to the next premarket, never to the locally inferred overnight window.
    if (isUsEquityTradingDay(localDate) && minutes < OVERNIGHT_END_MINUTES) {
      return getDateAtNewYorkTime(parts.year, parts.month, parts.day, OVERNIGHT_END_MINUTES);
    }

    const nextTradingDate = getNextTradingDateAfter(localDate);
    return getDateAtNewYorkTime(
      nextTradingDate.getUTCFullYear(),
      nextTradingDate.getUTCMonth() + 1,
      nextTradingDate.getUTCDate(),
      OVERNIGHT_END_MINUTES
    );
  }

  if (session === 'OVERNIGHT') {
    const tradeDate = minutes >= OVERNIGHT_START_MINUTES
      ? addCalendarDays(localDate, 1)
      : localDate;
    return getDateAtNewYorkTime(
      tradeDate.getUTCFullYear(),
      tradeDate.getUTCMonth() + 1,
      tradeDate.getUTCDate(),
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

/**
 * Resolve the next local quote-refresh window independently of the displayed
 * market-status countdown. The 21:00 overnight window is refresh gating only;
 * it does not claim that a broker or venue accepts trading at that time.
 */
export function getUsEquityNextQuoteRefreshAt(date = new Date()): Date | null {
  const parts = newYorkParts(date);
  const localDate = calendarDate(parts.year, parts.month, parts.day);
  const candidates: Date[] = [];

  for (let offset = 0; offset <= 14; offset += 1) {
    const tradingDate = addCalendarDays(localDate, offset);
    if (!isUsEquityTradingDay(tradingDate)) continue;

    const premarketAt = getDateAtNewYorkTime(
      tradingDate.getUTCFullYear(),
      tradingDate.getUTCMonth() + 1,
      tradingDate.getUTCDate(),
      4 * 60
    );
    if (premarketAt.getTime() > date.getTime()) candidates.push(premarketAt);

    const overnightStartDate = addCalendarDays(tradingDate, -1);
    if (isOvernightSessionEnabled(overnightStartDate)) {
      const overnightAt = getDateAtNewYorkTime(
        overnightStartDate.getUTCFullYear(),
        overnightStartDate.getUTCMonth() + 1,
        overnightStartDate.getUTCDate(),
        OVERNIGHT_START_MINUTES
      );
      if (overnightAt.getTime() > date.getTime()) candidates.push(overnightAt);
    }
  }

  return candidates.sort((left, right) => left.getTime() - right.getTime())[0] ?? null;
}

/** Stable identity for a market session, including one continuous closed interval. */
export function getUsEquityMarketSessionKey(date = new Date()): string {
  const parts = newYorkParts(date);
  const localDate = calendarDate(parts.year, parts.month, parts.day);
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
