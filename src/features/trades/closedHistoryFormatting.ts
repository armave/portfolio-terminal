import { formatUSD } from '../../utils/formatters';
import { getAppLanguage, translateText } from '../../services/i18n';
import type { ClosedHistoryTradeLike } from './closedHistoryRows';

type ClosedHistoryLocale = 'ru-RU' | 'en-US' | 'en-GB';

const closedTradeDateFormatters = new Map<ClosedHistoryLocale, Intl.DateTimeFormat>();
const closedTradeTimestampFormatters = new Map<ClosedHistoryLocale, Intl.DateTimeFormat>();
const closedTradePriceFormatters = new Map<Exclude<ClosedHistoryLocale, 'en-GB'>, Intl.NumberFormat>();
const closedTradeQuantityFormatters = new Map<Exclude<ClosedHistoryLocale, 'en-GB'>, Intl.NumberFormat>();
const closedTradeMoneyFormatters = new Map<string, Intl.NumberFormat | null>();

function getClosedTradeDateFormatter(locale: ClosedHistoryLocale): Intl.DateTimeFormat {
  let formatter = closedTradeDateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      day: '2-digit',
      month: 'short',
      year: '2-digit'
    });
    closedTradeDateFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradeTimestampFormatter(locale: Exclude<ClosedHistoryLocale, 'en-GB'>): Intl.DateTimeFormat {
  let formatter = closedTradeTimestampFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short'
    });
    closedTradeTimestampFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradePriceFormatter(locale: Exclude<ClosedHistoryLocale, 'en-GB'>): Intl.NumberFormat {
  let formatter = closedTradePriceFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4
    });
    closedTradePriceFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradeQuantityFormatter(locale: Exclude<ClosedHistoryLocale, 'en-GB'>): Intl.NumberFormat {
  let formatter = closedTradeQuantityFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      maximumFractionDigits: 4
    });
    closedTradeQuantityFormatters.set(locale, formatter);
  }
  return formatter;
}

function getClosedTradeMoneyFormatter(
  locale: Exclude<ClosedHistoryLocale, 'en-GB'>,
  currency: string
): Intl.NumberFormat | null {
  const key = `${locale}:${currency}`;
  if (closedTradeMoneyFormatters.has(key)) return closedTradeMoneyFormatters.get(key) ?? null;
  try {
    const formatter = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      maximumFractionDigits: 2
    });
    closedTradeMoneyFormatters.set(key, formatter);
    if (closedTradeMoneyFormatters.size > 64) {
      const oldestKey = closedTradeMoneyFormatters.keys().next().value;
      if (oldestKey) closedTradeMoneyFormatters.delete(oldestKey);
    }
    return formatter;
  } catch {
    closedTradeMoneyFormatters.set(key, null);
    return null;
  }
}

function getClosedHistoryNumberLocale(): Exclude<ClosedHistoryLocale, 'en-GB'> {
  return getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
}

export function getClosedTradeDate(trade: ClosedHistoryTradeLike): Date | null {
  const rawDate = trade?.exitDate || trade?.sellDate || trade?.closedAt || trade?.date;
  let closedDate: Date | null = null;
  if (typeof rawDate === 'number') closedDate = new Date(rawDate);
  else if (typeof rawDate === 'string') {
    const parsed = Date.parse(rawDate);
    if (!Number.isNaN(parsed)) closedDate = new Date(parsed);
  }
  return closedDate && !Number.isNaN(closedDate.getTime()) ? closedDate : null;
}

export function getClosedTradeDurationDays(trade: ClosedHistoryTradeLike): number | null {
  const rawDuration = trade?.holdingDays ?? trade?.daysHeld;
  let durationDays = rawDuration == null ? null : Number(rawDuration);
  if (durationDays !== null && (!Number.isFinite(durationDays) || durationDays < 0)) durationDays = null;
  const buyDate = trade.buyDate ?? trade.purchaseDate;
  const sellDate = trade.sellDate ?? trade.exitDate;
  if (
    (durationDays === null || durationDays <= 0) &&
    buyDate !== null && buyDate !== undefined &&
    sellDate !== null && sellDate !== undefined
  ) {
    const buyTime = new Date(buyDate).getTime();
    const sellTime = new Date(sellDate).getTime();
    if (!Number.isNaN(buyTime) && !Number.isNaN(sellTime)) {
      durationDays = Math.max(0, (sellTime - buyTime) / 86_400_000);
    }
  }
  return durationDays;
}

export function formatClosedTradeDuration(durationDays: number | null): string {
  if (durationDays === null) return '—';
  return durationDays < 1
    ? Math.round(durationDays * 24) + ' ' + translateText('hrs', getAppLanguage())
    : durationDays.toFixed(1) + ' ' + translateText('days', getAppLanguage());
}

export function formatClosedTradeDate(date: Date | null): string {
  return date
    ? getClosedTradeDateFormatter(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-GB').format(date)
    : translateText('Unknown', getAppLanguage());
}

export function formatClosedTradePrice(value: unknown, currency: unknown): string {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return '—';
  const formatted = getClosedTradePriceFormatter(getClosedHistoryNumberLocale()).format(numeric);
  const currencyCode = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  return currencyCode ? `${formatted} ${currencyCode}` : formatted;
}

export function formatClosedTradeTimestamp(value: string | number | null): string {
  if (value === null || value === undefined || value === '') return '—';
  const milliseconds = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(milliseconds)) return '—';
  return getClosedTradeTimestampFormatter(getClosedHistoryNumberLocale()).format(new Date(milliseconds));
}

export function formatClosedTradeQuantity(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return getClosedTradeQuantityFormatter(getClosedHistoryNumberLocale()).format(value);
}

export function formatClosedTradeMoney(value: number | null, currency: string): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const normalizedCurrency = String(currency || '').trim().toUpperCase();
  if (!normalizedCurrency) return '—';
  if (normalizedCurrency === 'USD') return formatUSD(value);
  return getClosedTradeMoneyFormatter(getClosedHistoryNumberLocale(), normalizedCurrency)?.format(value) ?? '—';
}