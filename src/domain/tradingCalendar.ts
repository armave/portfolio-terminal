type ProjectionKind = 'entry' | 'today' | 'next-trading-day' | 'week-end' | 'weekly' | 'breakeven' | 'balance-floor';

interface ProjectionDate {
  date: Date;
  daysFromToday: number;
  kind: ProjectionKind;
  label?: string;
}

interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

function getProjectionMilestoneLabel(
  daysFromToday: number,
  kind: ProjectionKind
): string {
  if (kind === 'entry') return 'Entry';
  if (kind === 'today') return 'Today';
  if (kind === 'next-trading-day') return `(NTD · +${daysFromToday}d)`;
  if (kind === 'week-end') return `(EOW · +${daysFromToday}d)`;
  if (kind === 'breakeven') return 'BREAKEVEN';
  if (kind === 'balance-floor') return 'BALANCE FLOOR';
  return `(+${daysFromToday}d)`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const US_EQUITY_TIME_ZONE = 'America/New_York';
const newYorkDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: US_EQUITY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

/**
 * Resolve an instant into the US-equity market calendar date. The returned
 * fields are independent of the host/browser timezone and handle DST through
 * the IANA America/New_York rules.
 */
function getNewYorkDateParts(date: Date): CalendarDateParts | null {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
  const formatted = newYorkDateFormatter.formatToParts(date);
  const values = new Map(formatted.map(part => [part.type, part.value]));
  const year = Number(values.get('year'));
  const month = Number(values.get('month'));
  const day = Number(values.get('day'));
  if (![year, month, day].every(Number.isInteger) || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  return { year, month, day };
}

/** Calendar dates are represented at UTC noon to keep their date stable in all zones. */
function calendarDate(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function normalizeCalendarDate(date: Date): Date {
  const parts = getNewYorkDateParts(date);
  return parts ? calendarDate(parts.year, parts.month, parts.day) : new Date(Number.NaN);
}

function dateKey(date: Date): string {
  const parts = getNewYorkDateParts(date);
  return parts
    ? `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
    : '';
}

function addDays(date: Date, days: number): Date {
  const parts = getNewYorkDateParts(date);
  if (!parts || !Number.isFinite(days)) return new Date(Number.NaN);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12));
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay();
}

function nthWeekdayOfMonth(year: number, monthIndex: number, weekday: number, occurrence: number): Date {
  const firstWeekday = new Date(Date.UTC(year, monthIndex, 1, 12)).getUTCDay();
  const day = 1 + (weekday - firstWeekday + 7) % 7 + (occurrence - 1) * 7;
  return calendarDate(year, monthIndex + 1, day);
}

function lastWeekdayOfMonth(year: number, monthIndex: number, weekday: number): Date {
  const last = new Date(Date.UTC(year, monthIndex + 1, 0, 12));
  const day = last.getUTCDate() - (last.getUTCDay() - weekday + 7) % 7;
  return calendarDate(year, monthIndex + 1, day);
}

function observedFixedHoliday(year: number, monthIndex: number, day: number): Date {
  const holiday = calendarDate(year, monthIndex + 1, day);
  const weekday = holiday.getUTCDay();
  if (weekday === 6) return addDays(holiday, -1);
  if (weekday === 0) return addDays(holiday, 1);
  return holiday;
}

function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return calendarDate(year, month, day);
}

function usEquityMarketHolidays(year: number): Set<string> {
  const holidays = new Set<string>();
  const add = (date: Date) => holidays.add(dateKey(date));
  add(observedFixedHoliday(year, 0, 1));
  add(nthWeekdayOfMonth(year, 0, 1, 3));
  add(nthWeekdayOfMonth(year, 1, 1, 3));
  add(addDays(easterSunday(year), -2));
  add(lastWeekdayOfMonth(year, 4, 1));
  // NYSE began observing Juneteenth in 2022; do not close earlier years.
  if (year >= 2022) add(observedFixedHoliday(year, 5, 19));
  add(observedFixedHoliday(year, 6, 4));
  add(nthWeekdayOfMonth(year, 8, 1, 1));
  add(nthWeekdayOfMonth(year, 10, 4, 4));
  add(observedFixedHoliday(year, 11, 25));

  const nextNewYear = observedFixedHoliday(year + 1, 0, 1);
  if (getNewYorkDateParts(nextNewYear)?.year === year) add(nextNewYear);
  return holidays;
}

export function isStockHoliday(date: Date): boolean {
  const parts = getNewYorkDateParts(date);
  return parts ? usEquityMarketHolidays(parts.year).has(dateKey(date)) : false;
}

export function isTradingDay(date: Date): boolean {
  const parts = getNewYorkDateParts(date);
  if (!parts) return false;
  const weekday = weekdayOf(parts.year, parts.month, parts.day);
  if (weekday === 0 || weekday === 6) return false;
  return !usEquityMarketHolidays(parts.year).has(dateKey(date));
}

/** Explicitly named alias for callers that need to distinguish US equity calendars. */
export function isUsEquityTradingDay(date: Date): boolean {
  return isTradingDay(date);
}

export function getNextTradingDay(fromDate: Date): Date {
  let candidate = addDays(normalizeCalendarDate(fromDate), 1);
  while (Number.isFinite(candidate.getTime()) && !isTradingDay(candidate)) {
    candidate = addDays(candidate, 1);
  }
  return candidate;
}

function rollForwardToTradingDay(date: Date): Date {
  let result = normalizeCalendarDate(date);
  while (Number.isFinite(result.getTime()) && !isTradingDay(result)) result = addDays(result, 1);
  return result;
}

function rollBackwardToTradingDay(date: Date): Date {
  let result = normalizeCalendarDate(date);
  while (Number.isFinite(result.getTime()) && !isTradingDay(result)) result = addDays(result, -1);
  return result;
}

export function getClosestTradingDay(date: Date): Date {
  const normalized = normalizeCalendarDate(date);
  if (!Number.isFinite(normalized.getTime())) return normalized;
  if (isTradingDay(normalized)) return normalized;
  const forward = rollForwardToTradingDay(normalized);
  const backward = rollBackwardToTradingDay(normalized);
  const diffForward = Math.abs(calendarDayDifference(normalized, forward));
  const diffBackward = Math.abs(calendarDayDifference(normalized, backward));
  return diffForward <= diffBackward ? forward : backward;
}

function getLastTradingDayOfWeek(date: Date): Date {
  const parts = getNewYorkDateParts(date);
  if (!parts) return new Date(Number.NaN);
  const weekday = weekdayOf(parts.year, parts.month, parts.day);
  const friday = addDays(date, 5 - weekday);
  return rollBackwardToTradingDay(friday);
}

function calendarDayDifference(from: Date, to: Date): number {
  const fromParts = getNewYorkDateParts(from);
  const toParts = getNewYorkDateParts(to);
  if (!fromParts || !toParts) return Number.NaN;
  const fromUtc = Date.UTC(fromParts.year, fromParts.month - 1, fromParts.day);
  const toUtc = Date.UTC(toParts.year, toParts.month - 1, toParts.day);
  return Math.round((toUtc - fromUtc) / DAY_MS);
}

export function getUsEquityProjectionDates(
  today = new Date(),
  entryDate?: string,
  horizonDays?: number,
  horizonKind: 'breakeven' | 'balance-floor' = 'breakeven'
): ProjectionDate[] {
  const todayParts = getNewYorkDateParts(today);
  if (!todayParts) return [];
  const start = calendarDate(todayParts.year, todayParts.month, todayParts.day);

  const projections: ProjectionDate[] = [];
  if (entryDate && /^\d{4}-\d{2}-\d{2}$/.test(entryDate)) {
    const [year, month, day] = entryDate.split('-').map(Number);
    const entry = calendarDate(year, month, day);
    const isValidEntry = entry.getUTCFullYear() === year &&
      entry.getUTCMonth() === month - 1 &&
      entry.getUTCDate() === day;
    if (isValidEntry && calendarDayDifference(entry, start) > 0) {
      const daysFromToday = calendarDayDifference(start, entry);
      projections.push({
        date: entry,
        daysFromToday,
        kind: 'entry',
        label: getProjectionMilestoneLabel(daysFromToday, 'entry')
      });
    }
  }

  projections.push({
    date: start,
    daysFromToday: 0,
    kind: 'today',
    label: getProjectionMilestoneLabel(0, 'today')
  });

  const isWorkingDay = isTradingDay(start);
  if (!isWorkingDay) {
    const nextTradingDay = getNextTradingDay(start);
    const nextTradingDays = calendarDayDifference(start, nextTradingDay);
    projections.push({
      date: nextTradingDay,
      daysFromToday: nextTradingDays,
      kind: 'next-trading-day',
      label: getProjectionMilestoneLabel(nextTradingDays, 'next-trading-day')
    });
  } else {
    const eowDate = getLastTradingDayOfWeek(start);
    const eowDays = calendarDayDifference(start, eowDate);
    if (eowDays > 0) {
      projections.push({
        date: eowDate,
        daysFromToday: eowDays,
        kind: 'week-end',
        label: getProjectionMilestoneLabel(eowDays, 'week-end')
      });
    }
  }

  const referenceDate = getClosestTradingDay(start);
  const hasProjectionHorizon = Number.isFinite(horizonDays) && Number(horizonDays) >= 0;
  const horizon = hasProjectionHorizon ? Number(horizonDays) : null;
  const seenKeys = new Set<string>(projections.map((projection) => dateKey(projection.date)));

  // Keep the original nine weekly checkpoints without a calculable horizon.
  // Otherwise continue weekly rows up to the requested projection milestone.
  const weeklyLimit = horizon === null ? 9 : Math.ceil(horizon / 7);
  for (let week = 1; week <= weeklyLimit; week++) {
    const targetDate = addDays(referenceDate, week * 7);
    const projectedDate = rollForwardToTradingDay(targetDate);
    const daysFromToday = calendarDayDifference(start, projectedDate);
    if (horizon !== null && daysFromToday > horizon) break;
    const key = dateKey(projectedDate);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    projections.push({ date: projectedDate, daysFromToday, kind: 'weekly', label: `(+${daysFromToday}d)` });
  }

  if (horizon !== null) {
    // Exclude checkpoints beyond the horizon and mark the exact calendar day
    // the requested projection milestone is reached, including weekends.
    for (let index = projections.length - 1; index >= 0; index--) {
      const item = projections[index];
      if (item.kind !== 'entry' && item.kind !== 'today' && item.daysFromToday > horizon) projections.splice(index, 1);
    }
    if (horizon > 0) {
      const milestoneDate = addDays(start, horizon);
      const key = dateKey(milestoneDate);
      const existing = projections.find((item) => dateKey(item.date) === key);
      if (existing) {
        existing.kind = horizonKind;
        existing.label = getProjectionMilestoneLabel(horizon, horizonKind);
      } else {
        projections.push({
          date: milestoneDate,
          daysFromToday: horizon,
          kind: horizonKind,
          label: getProjectionMilestoneLabel(horizon, horizonKind)
        });
      }
    }
  }
  return projections;
}

/**
 * Buy More scenario rows represent exchange sessions only. When the current
 * calendar day is closed, omit it and start at the next available trading day.
 */
export function getUsEquityTradingProjectionDates(
  today = new Date(),
  entryDate?: string,
  breakevenDays?: number
): ProjectionDate[] {
  const todayParts = getNewYorkDateParts(today);
  if (!todayParts) return [];
  const start = calendarDate(todayParts.year, todayParts.month, todayParts.day);
  const byDate = new Map<string, ProjectionDate>();

  for (const projection of getUsEquityProjectionDates(start, entryDate, breakevenDays)) {
    let candidate = projection;
    if (!isUsEquityTradingDay(projection.date)) {
      // A breakeven reached on a closed day is represented at the next
      // exchange session; all other closed dates are omitted.
      if (projection.kind !== 'breakeven') continue;
      const nextTradingDate = rollForwardToTradingDay(projection.date);
      candidate = {
        ...projection,
        date: nextTradingDate,
        daysFromToday: calendarDayDifference(start, nextTradingDate)
      };
    }

    const key = dateKey(candidate.date);
    const existing = byDate.get(key);
    // When a weekend/holiday breakeven rolls onto an existing checkpoint,
    // keep a single row and preserve its breakeven marker.
    if (!existing || candidate.kind === 'breakeven') byDate.set(key, candidate);
  }

  return [...byDate.values()].sort((left, right) => left.date.getTime() - right.date.getTime());
}
