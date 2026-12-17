import { getAppLanguage, translateText } from '../services/i18n';
import { DEFAULT_ADMIN_REFRESH_INTERVAL_MS } from '../services/portfolioAutoRefresh';
import { getDateTimeFormatter, getNumberFormatter } from './intlFormatters';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function currentNumberLocale(): string {
  return getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
}

function formatRussianMonth(monthIndex: number): string {
  return getDateTimeFormatter('ru-RU', { month: 'short' }).format(new Date(2000, monthIndex, 1));
}

export function formatTrancheDate(dateStr?: string | number | null): string {
  if (!dateStr || typeof dateStr !== 'string') return translateText('New');
  const trimmed = dateStr.trim();
  if (!trimmed || trimmed.toLowerCase() === 'new') return translateText('New');
  const isRussian = getAppLanguage() === 'ru';

  const ymdMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    const year = Number(ymdMatch[1]);
    const month = Number(ymdMatch[2]) - 1;
    const day = Number(ymdMatch[3]);
    if (month >= 0 && month < 12 && day >= 1 && day <= 31) {
      if (!isRussian) return `${String(day).padStart(2, '0')} ${MONTH_NAMES[month]}`;
      const date = new Date(year, month, day);
      return getDateTimeFormatter('ru-RU', { day: '2-digit', month: 'short' }).format(date);
    }
  }

  const shortMatch = trimmed.match(/^(\d{1,2})\s+([A-Za-z]{3,})/i) ||
    trimmed.match(/^([A-Za-z]{3,})\s+(\d{1,2})/i);
  if (shortMatch) {
    const firstIsDay = /^\d+$/.test(shortMatch[1]);
    const day = Number(firstIsDay ? shortMatch[1] : shortMatch[2]);
    const monthText = (firstIsDay ? shortMatch[2] : shortMatch[1]).slice(0, 3).toLowerCase();
    const monthIndex = MONTH_NAMES.findIndex((month) => month.toLowerCase() === monthText);
    if (monthIndex >= 0 && day >= 1 && day <= 31) {
      const dayText = String(day).padStart(2, '0');
      return isRussian ? dayText + ' ' + formatRussianMonth(monthIndex) : dayText + MONTH_NAMES[monthIndex];
    }
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    if (!isRussian) return `${String(parsed.getDate()).padStart(2, '0')} ${MONTH_NAMES[parsed.getMonth()]}`;
    return getDateTimeFormatter('ru-RU', { day: '2-digit', month: 'short' }).format(parsed);
  }
  return trimmed;
}

export function formatUSD(val: unknown): string {
  const num = Number(val) || 0;
  const sign = num < 0 ? '−' : '';
  const amount = Math.abs(num).toLocaleString(currentNumberLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  const currencySymbol = String.fromCharCode(36);
  return sign + currencySymbol + amount;
}

/** Formats an already-currency-labelled table value with locale grouping and consistent signs. */
export function formatUSDDisplayValue(value: string): string {
  const match = value.trim().match(/^([+\-−]?)\s*\$\s*([\d,]+(?:\.\d+)?)$/);
  if (!match) return value;

  const amount = Number(match[2].replace(/,/g, ''));
  if (!Number.isFinite(amount)) return value;

  const sign = match[1] === '+' ? '+' : match[1] ? '−' : '';
  return sign + formatUSD(amount);
}

export function formatQuoteVolume(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return getNumberFormatter(currentNumberLocale(), {
    notation: 'compact',
    maximumFractionDigits: 1
  }).format(value);
}

/** Formats provider-reported USD turnover; never derives money from share count or price. */
export function formatQuoteTurnover(value: unknown, currency?: unknown): string | null {
  const normalizedCurrency = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (normalizedCurrency !== 'USD' || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const compactValue = getNumberFormatter(currentNumberLocale(), {
    notation: 'compact',
    maximumFractionDigits: 1
  }).format(value);
  return '$' + compactValue;
}

export type QuoteFreshness = 'fresh' | 'stale' | 'delayed' | 'unknown' | 'unavailable';

interface QuoteFreshnessInput {
  quoteUpdatedAt?: number;
  quoteSource?: string;
  sourceTimestamp?: number;
  marketState?: string;
  quoteDetails?: {
    receivedAt?: number;
    provider?: string;
    sourceTimestamp?: number;
    marketState?: string;
    freshness?: 'fresh' | 'stale' | 'delayed' | 'indicative' | 'unknown';
    delayClass?: 'live' | 'delayed' | 'indicative' | 'unknown';
    cacheStatus?: 'network' | 'fresh-cache' | 'stale-fallback';
  };
}

export function getQuoteFreshness(
  holding: QuoteFreshnessInput,
  now = Date.now(),
  refreshIntervalMs = DEFAULT_ADMIN_REFRESH_INTERVAL_MS
): QuoteFreshness {
  if (holding.quoteSource === 'Manual' || holding.quoteSource === 'Trade input') return 'unavailable';
  if (holding.quoteDetails?.cacheStatus === 'stale-fallback') return 'stale';

  // Preserve explicit provider delay/quality classifications. In particular,
  // indicative data must never be promoted to fresh by a recent receipt time.
  const delayClass = holding.quoteDetails?.delayClass;
  const providerFreshness = holding.quoteDetails?.freshness;
  if (delayClass === 'indicative' || providerFreshness === 'indicative' || providerFreshness === 'unknown') {
    return 'unknown';
  }
  if (delayClass === 'delayed' || providerFreshness === 'delayed') return 'delayed';
  if (providerFreshness === 'stale') return 'stale';

  const sourceTimestamp = Number(holding.sourceTimestamp ?? holding.quoteDetails?.sourceTimestamp);
  if (!Number.isFinite(sourceTimestamp) || sourceTimestamp <= 0) {
    return holding.quoteUpdatedAt || holding.quoteSource ? 'unknown' : 'unavailable';
  }

  const staleAfterMs = Math.max(5 * 60 * 1000, refreshIntervalMs * 2);
  const ageMs = now - sourceTimestamp;
  if (ageMs < 0) return 'stale';
  const marketState = holding.marketState ?? holding.quoteDetails?.marketState;
  if (ageMs > staleAfterMs) return marketState === 'CLOSED' ? 'delayed' : 'stale';
  return 'fresh';
}

export interface QuoteFreshnessSummary {
  total: number;
  fresh: number;
  stale: number;
  delayed: number;
  unknown: number;
  unavailable: number;
}

export function summarizeQuoteFreshness(
  holdings: readonly QuoteFreshnessInput[],
  now = Date.now(),
  refreshIntervalMs = DEFAULT_ADMIN_REFRESH_INTERVAL_MS
): QuoteFreshnessSummary {
  const summary: QuoteFreshnessSummary = {
    total: holdings.length,
    fresh: 0,
    stale: 0,
    delayed: 0,
    unknown: 0,
    unavailable: 0
  };

  for (const holding of holdings) {
    summary[getQuoteFreshness(holding, now, refreshIntervalMs)] += 1;
  }

  return summary;
}

export function formatQuoteFreshnessSummary(summary: QuoteFreshnessSummary): string {
  const labels: Array<[Exclude<QuoteFreshness, 'unavailable'> | 'unavailable', string]> = [
    ['fresh', 'Fresh'],
    ['stale', 'Stale'],
    ['delayed', 'Delayed'],
    ['unknown', 'Time unknown'],
    ['unavailable', 'Not fetched']
  ];
  return labels
    .filter(([status]) => summary[status] > 0)
    .map(([status, label]) => `${translateText(label)}: ${summary[status]}`)
    .join(' · ');
}

export function getQuoteLastFetchedAt(holding: QuoteFreshnessInput): number | null {
  const candidates = [
    holding.quoteUpdatedAt,
    holding.quoteDetails?.receivedAt
  ];
  const timestamp = candidates.find(value =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  );
  return typeof timestamp === 'number' ? timestamp : null;
}

/** Formats only the application's successful quote receipt time; never provider observation time. */
export function formatQuoteLastFetched(holding: QuoteFreshnessInput): string {
  const timestamp = getQuoteLastFetchedAt(holding);
  if (timestamp === null) return translateText('Last fetched time unavailable');
  const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
  const time = getDateTimeFormatter(locale, {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(timestamp);
  return `${translateText('Last fetched')}: ${time}`;
}

/** Returns only the quote provider attribution, without freshness or receipt-time details. */
export function formatQuoteProviderName(holding: QuoteFreshnessInput): string {
  if (holding.quoteSource === 'Manual' || holding.quoteSource === 'Trade input') {
    return translateText(holding.quoteSource);
  }
  return holding.quoteSource || holding.quoteDetails?.provider || translateText('Source unavailable');
}

export function formatQuoteMetadata(
  holding: QuoteFreshnessInput,
  refreshIntervalMs = DEFAULT_ADMIN_REFRESH_INTERVAL_MS
): string {
  const freshness = getQuoteFreshness(holding, Date.now(), refreshIntervalMs);
  if (freshness === 'unavailable') {
    if (holding.quoteSource === 'Manual' || holding.quoteSource === 'Trade input') {
      return translateText(holding.quoteSource);
    }
    const provider = holding.quoteSource || holding.quoteDetails?.provider;
    return provider
      ? [translateText('Unknown'), provider, formatQuoteLastFetched(holding)].join(' · ')
      : translateText('Not fetched');
  }

  const freshnessLabels: Record<Exclude<QuoteFreshness, 'unavailable'>, string> = {
    fresh: 'Fresh',
    stale: 'Stale',
    delayed: 'Delayed',
    unknown: 'Unknown'
  };
  const provider = holding.quoteSource || holding.quoteDetails?.provider || translateText('Source unavailable');
  return [
    translateText(freshnessLabels[freshness]),
    provider,
    formatQuoteLastFetched(holding)
  ].join(' · ');
}

export function formatRiskTrigger(triggerValue: number, currentValue: number): string {
  if (currentValue <= 0) return `Position value ${formatUSD(triggerValue)}`;

  const bufferPct = ((currentValue - triggerValue) / currentValue) * 100;
  if (bufferPct < 0) {
    return `Position value ${formatUSD(triggerValue)} (already${Math.abs(bufferPct).toFixed(1)}% below trigger)`;
  }
  return `Position value ${formatUSD(triggerValue)}`;
}


/**
 * Decode HTML character references in plain text without parsing HTML.
 * Unknown entities are preserved, and decoding happens only once.
 */
export function decodeHtmlEntities(text: string): string {
  const namedEntities: Record<string, string> = {
    amp: '&', apos: "'", quot: '"', lt: '<', gt: '>',
    nbsp: '\u00a0', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
    hellip: '\u2026', ndash: '\u2013', mdash: '\u2014',
    lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
    bull: '\u2022', euro: '\u20ac', pound: '\u00a3', yen: '\u00a5',
    cent: '\u00a2', deg: '\u00b0', plusmn: '\u00b1', times: '\u00d7',
    divide: '\u00f7', acute: '\u00b4', laquo: '\u00ab', raquo: '\u00bb',
    sect: '\u00a7', para: '\u00b6', middot: '\u00b7',
  };

  return text.replace(/&(#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi, (entity, reference: string) => {
    if (reference[0] !== '#') return namedEntities[reference.toLowerCase()] ?? entity;

    const isHex = reference[1]?.toLowerCase() === 'x';
    const codePoint = Number.parseInt(reference.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    if (
      !Number.isInteger(codePoint) ||
      codePoint <= 0 ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return '\ufffd';
    }

    return String.fromCodePoint(codePoint);
  });
}
