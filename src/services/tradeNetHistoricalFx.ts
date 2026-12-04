export const TRADE_NET_HISTORICAL_FX_PROVIDER = 'TRADENET' as const;

export type HistoricalFxQuality = 'complete' | 'partial' | 'unavailable';
export type HistoricalFxFreshness = 'same-date' | 'carried-forward' | 'unavailable' | 'unknown';

export interface HistoricalFxRateRequest {
  baseCurrency: string;
  currencies: readonly string[];
  requestedDate: string;
  source?: string | null;
}

export interface HistoricalFxRate {
  baseCurrency: string;
  quoteCurrency: string;
  direction: 'BASE_TO_QUOTE';
  requestedDate: string;
  effectiveDate: string | null;
  rate: number | null;
  sources: string[];
  sourceTitles: string[];
  receivedAt: number;
  status: 'available' | 'unavailable';
  quality: HistoricalFxQuality;
  freshness: HistoricalFxFreshness;
  carriedForward: boolean | null;
  issues: string[];
}

export interface HistoricalFxRateBatch {
  provider: typeof TRADE_NET_HISTORICAL_FX_PROVIDER;
  baseCurrency: string;
  requestedDate: string;
  requestedSource: string | null;
  receivedAt: number;
  rates: HistoricalFxRate[];
  quality: HistoricalFxQuality;
  issues: string[];
}

type UnknownRecord = Record<string, unknown>;
type ParsedRate =
  | { kind: 'available'; rate: number }
  | { kind: 'unavailable' }
  | { kind: 'invalid' };

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeCurrency(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

function normalizeDateOnly(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    ? value
    : null;
}

function normalizeSource(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z0-9_-]{1,24}$/.test(normalized) ? normalized : null;
}

function normalizeStringArray(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).flatMap((item) => {
    if (typeof item !== 'string') return [];
    const normalized = item.trim();
    return normalized && normalized.length <= maxLength ? [normalized] : [];
  });
}

function parseProviderRate(value: unknown): ParsedRate {
  if (value === null || (typeof value === 'string' && /^N\/A$/i.test(value.trim()))) {
    return { kind: 'unavailable' };
  }
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !value.trim())) {
    return { kind: 'invalid' };
  }
  const rate = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(rate) && rate > 0
    ? { kind: 'available', rate }
    : { kind: 'invalid' };
}

function ratesConflict(left: ParsedRate, right: ParsedRate): boolean {
  if (left.kind !== right.kind) return true;
  if (left.kind !== 'available' || right.kind !== 'available') return false;
  return Math.abs(left.rate - right.rate) > Math.max(1e-10, Math.abs(left.rate) * 1e-8);
}

function deriveFreshness(
  effectiveDate: string | null,
  requestedDate: string,
  quality: HistoricalFxQuality
): HistoricalFxFreshness {
  if (quality === 'unavailable') return 'unavailable';
  if (quality !== 'complete' || !effectiveDate) return 'unknown';
  return effectiveDate < requestedDate ? 'carried-forward' : 'same-date';
}

function deriveBatchQuality(
  rates: readonly HistoricalFxRate[],
  issues: readonly string[]
): HistoricalFxQuality {
  if (rates.length > 0 && rates.every((rate) => rate.quality === 'unavailable')) {
    return 'unavailable';
  }
  if (rates.length > 0 && issues.length === 0 &&
      rates.every((rate) => rate.quality === 'complete')) {
    return 'complete';
  }
  return 'partial';
}

function normalizeRequest(request: HistoricalFxRateRequest): {
  baseCurrency: string;
  currencies: string[];
  requestedDate: string;
  requestedSource: string | null;
} | null {
  const baseCurrency = normalizeCurrency(request.baseCurrency);
  const requestedDate = normalizeDateOnly(request.requestedDate);
  const currencies = Array.isArray(request.currencies)
    ? request.currencies.map(normalizeCurrency)
    : [];
  const requestedSource = request.source == null || request.source === ''
    ? null
    : normalizeSource(request.source);
  if (!baseCurrency || !requestedDate || currencies.length < 1 || currencies.length > 20 ||
      currencies.some((currency) => currency === null || currency === baseCurrency) ||
      new Set(currencies).size !== currencies.length ||
      (request.source != null && request.source !== '' && requestedSource === null)) {
    return null;
  }
  return {
    baseCurrency,
    currencies: currencies as string[],
    requestedDate,
    requestedSource
  };
}

/**
 * Normalizes the documented TradeNet dated cross-rate response into a separate
 * date-only contract. It never invents an intraday timestamp and does not make
 * a portfolio-conversion decision.
 */
export function normalizeTradeNetHistoricalFxResponse(
  raw: unknown,
  request: HistoricalFxRateRequest,
  receivedAt: number
): HistoricalFxRateBatch | null {
  const normalizedRequest = normalizeRequest(request);
  if (!normalizedRequest || !Number.isSafeInteger(receivedAt) || receivedAt <= 0) return null;

  const { baseCurrency, currencies, requestedDate, requestedSource } = normalizedRequest;
  const root = isRecord(raw) && isRecord(raw.result) ? raw.result : raw;
  if (!isRecord(root) || root.error || root.errMsg) return null;
  const returnedBase = root.base_currency === undefined
    ? baseCurrency
    : normalizeCurrency(root.base_currency);
  if (returnedBase !== baseCurrency) return null;
  if (root.date !== undefined && root.date !== null &&
      normalizeDateOnly(root.date) !== requestedDate) return null;

  const summaryRates = isRecord(root.rates) ? root.rates : {};
  const detailRates = isRecord(root.details) ? root.details : {};
  const batchIssues: string[] = [];
  const rates: HistoricalFxRate[] = currencies.map((quoteCurrency) => {
    const issues: string[] = [];
    const detail = isRecord(detailRates[quoteCurrency])
      ? detailRates[quoteCurrency] as UnknownRecord
      : null;
    const hasDetailRate = Boolean(detail && Object.prototype.hasOwnProperty.call(detail, 'rate'));
    const detailRate = hasDetailRate ? parseProviderRate(detail?.rate) : null;
    const hasSummaryRate = Object.prototype.hasOwnProperty.call(summaryRates, quoteCurrency);
    const summaryRate = hasSummaryRate ? parseProviderRate(summaryRates[quoteCurrency]) : null;
    let parsedRate: ParsedRate = detailRate ?? summaryRate ?? { kind: 'invalid' };

    if (detailRate && summaryRate && ratesConflict(detailRate, summaryRate)) {
      parsedRate = { kind: 'invalid' };
      issues.push('TradeNet returned conflicting summary and detail rates; the quote was withheld.');
    }

    if (!detail) issues.push('TradeNet omitted per-currency source and effective-date details.');
    let effectiveDate = detail ? normalizeDateOnly(detail.date) : null;
    if (detail?.date !== undefined && detail.date !== null && !effectiveDate) {
      parsedRate = { kind: 'invalid' };
      issues.push('TradeNet returned an invalid effective date.');
    }
    if (effectiveDate && effectiveDate > requestedDate) {
      effectiveDate = null;
      parsedRate = { kind: 'invalid' };
      issues.push('TradeNet effective date is later than the requested date; the quote was withheld.');
    }

    const sources = normalizeStringArray(detail?.sources, 4, 24)
      .map((value) => value.toUpperCase())
      .filter((value) => /^[A-Z0-9_-]{1,24}$/.test(value));
    const sourceTitles = normalizeStringArray(detail?.sourceTitles, 4, 160);
    const sourceValid = sources.length > 0 && sourceTitles.length === sources.length;
    if (parsedRate.kind === 'available' && sources.length === 0) {
      issues.push('TradeNet source codes are missing; the quote is provisional.');
    } else if (parsedRate.kind === 'available' && !sourceValid) {
      issues.push('TradeNet source titles are missing or incomplete; the quote is provisional.');
    }
    if (requestedSource && parsedRate.kind === 'available' && !sources.includes(requestedSource)) {
      issues.push('TradeNet did not confirm the requested source for this currency.');
    }
    if (parsedRate.kind === 'invalid') {
      issues.push('TradeNet returned a missing or malformed rate; the quote is unavailable.');
    }

    const status = parsedRate.kind === 'available' ? 'available' : 'unavailable';
    const quality: HistoricalFxQuality = parsedRate.kind === 'unavailable'
      ? 'unavailable'
      : parsedRate.kind === 'invalid' || !detail || !effectiveDate || !sourceValid ||
          (requestedSource !== null && !sources.includes(requestedSource))
        ? 'partial'
        : 'complete';
    const rate = parsedRate.kind === 'available' ? parsedRate.rate : null;
    const carriedForward = effectiveDate ? effectiveDate < requestedDate : null;
    const row: HistoricalFxRate = {
      baseCurrency,
      quoteCurrency,
      direction: 'BASE_TO_QUOTE',
      requestedDate,
      effectiveDate,
      rate,
      sources,
      sourceTitles,
      receivedAt,
      status,
      quality,
      freshness: deriveFreshness(effectiveDate, requestedDate, quality),
      carriedForward,
      issues
    };
    batchIssues.push(...issues.map((issue) => quoteCurrency + ': ' + issue));
    return row;
  });

  return {
    provider: TRADE_NET_HISTORICAL_FX_PROVIDER,
    baseCurrency,
    requestedDate,
    requestedSource,
    receivedAt,
    rates,
    quality: deriveBatchQuality(rates, batchIssues),
    issues: batchIssues
  };
}


/**
 * Revalidates a Worker response at the browser boundary. Exact requested pair,
 * date, source, direction and receipt time are required. No intraday timestamp
 * is manufactured from a daily provider date.
 */
export function normalizeHistoricalFxRateBatch(
  raw: unknown,
  request: HistoricalFxRateRequest,
  now = Date.now()
): HistoricalFxRateBatch | null {
  const normalizedRequest = normalizeRequest(request);
  if (!normalizedRequest || !isRecord(raw)) return null;
  const { baseCurrency, currencies, requestedDate, requestedSource } = normalizedRequest;
  const receivedAt = raw.receivedAt;
  if (!Number.isSafeInteger(receivedAt) || (receivedAt as number) <= 0 ||
      (receivedAt as number) > now + 60_000 ||
      raw.provider !== TRADE_NET_HISTORICAL_FX_PROVIDER ||
      raw.baseCurrency !== baseCurrency || raw.requestedDate !== requestedDate ||
      (raw.requestedSource ?? null) !== requestedSource ||
      !Array.isArray(raw.rates) || raw.rates.length !== currencies.length) {
    return null;
  }

  const batchIssues = normalizeStringArray(raw.issues, 40, 240);
  const rates: HistoricalFxRate[] = [];
  for (let index = 0; index < currencies.length; index += 1) {
    const value = raw.rates[index];
    const quoteCurrency = currencies[index];
    if (!isRecord(value) || value.baseCurrency !== baseCurrency ||
        value.quoteCurrency !== quoteCurrency || value.direction !== 'BASE_TO_QUOTE' ||
        value.requestedDate !== requestedDate || value.receivedAt !== receivedAt) {
      return null;
    }

    let effectiveDate = value.effectiveDate === null ? null : normalizeDateOnly(value.effectiveDate);
    const dateValid = value.effectiveDate === null ||
      (effectiveDate !== null && effectiveDate <= requestedDate);
    const numericRate = value.rate === null
      ? null
      : typeof value.rate === 'number' && Number.isFinite(value.rate) && value.rate > 0
        ? value.rate
        : null;
    const sources = normalizeStringArray(value.sources, 4, 24)
      .map((source) => source.toUpperCase())
      .filter((source) => /^[A-Z0-9_-]{1,24}$/.test(source));
    const sourceTitles = normalizeStringArray(value.sourceTitles, 4, 160);
    const sourceValid = sources.length > 0 && sourceTitles.length === sources.length;
    const issues = normalizeStringArray(value.issues, 20, 240);
    const isAvailable = numericRate !== null && value.status === 'available';
    const quality: HistoricalFxQuality = isAvailable
      ? dateValid && effectiveDate !== null && sourceValid &&
          (!requestedSource || sources.includes(requestedSource))
        ? 'complete'
        : 'partial'
      : value.status === 'unavailable' && value.quality === 'unavailable' && value.rate === null
        ? 'unavailable'
        : 'partial';

    if (!dateValid) {
      effectiveDate = null;
      issues.push('The Worker returned an invalid or future effective date.');
    }
    if (isAvailable && !sourceValid) issues.push('The Worker returned incomplete source provenance.');
    const rate = dateValid && isAvailable ? numericRate : null;
    const carriedForward = dateValid && effectiveDate ? effectiveDate < requestedDate : null;
    rates.push({
      baseCurrency,
      quoteCurrency,
      direction: 'BASE_TO_QUOTE',
      requestedDate,
      effectiveDate,
      rate,
      sources,
      sourceTitles,
      receivedAt: receivedAt as number,
      status: rate !== null ? 'available' : 'unavailable',
      quality,
      freshness: deriveFreshness(effectiveDate, requestedDate, quality),
      carriedForward,
      issues
    });
  }

  return {
    provider: TRADE_NET_HISTORICAL_FX_PROVIDER,
    baseCurrency,
    requestedDate,
    requestedSource,
    receivedAt: receivedAt as number,
    rates,
    quality: deriveBatchQuality(rates, batchIssues),
    issues: batchIssues
  };
}
