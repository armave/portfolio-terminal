const TRADE_NET_HISTORICAL_FX_PROVIDER = 'TRADENET' as const;

type HistoricalFxQuality = 'complete' | 'partial' | 'unavailable';
type HistoricalFxFreshness = 'same-date' | 'carried-forward' | 'unavailable' | 'unknown';

export interface HistoricalFxRateRequest {
  baseCurrency: string;
  currencies: readonly string[];
  requestedDate: string;
  source?: string | null;
}

interface HistoricalFxRate {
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
  /** Client-only transport metadata; not part of the persisted provider payload. */
  cacheHit?: boolean;
  archived?: boolean;
}

type UnknownRecord = Record<string, unknown>;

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

function normalizeStringArray(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).flatMap((item) => {
    if (typeof item !== 'string') return [];
    const normalized = item.trim();
    return normalized && normalized.length <= maxLength ? [normalized] : [];
  });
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
    : typeof request.source === 'string'
      ? request.source.trim().toUpperCase()
      : null;
  if (!baseCurrency || !requestedDate || currencies.length < 1 || currencies.length > 20 ||
      currencies.some((currency) => currency === null || currency === baseCurrency) ||
      new Set(currencies).size !== currencies.length ||
      (request.source != null && request.source !== '' &&
        (requestedSource === null || !/^[A-Z0-9_-]{1,24}$/.test(requestedSource)))) {
    return null;
  }
  return { baseCurrency, currencies: currencies as string[], requestedDate, requestedSource };
}

/**
 * Revalidates the normalized Worker response in the browser. It preserves
 * daily precision and never creates an intraday FxRate from an effective date.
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
    const isUnavailable = value.status === 'unavailable' &&
      value.quality === 'unavailable' && value.rate === null;
    const quality: HistoricalFxQuality = isAvailable
      ? dateValid && effectiveDate !== null && sourceValid &&
          (!requestedSource || sources.includes(requestedSource))
        ? 'complete'
        : 'partial'
      : isUnavailable
        ? 'unavailable'
        : 'partial';

    if (!dateValid) {
      effectiveDate = null;
      issues.push('The Worker returned an invalid or future effective date.');
    }
    if (isAvailable && !sourceValid) issues.push('The Worker returned incomplete source provenance.');
    if (isAvailable && requestedSource && !sources.includes(requestedSource)) {
      issues.push('The Worker did not verify the requested FX source for this quote.');
    }
    const rate = dateValid && isAvailable ? numericRate : null;
    const carriedForward = dateValid && effectiveDate ? effectiveDate < requestedDate : null;
    rates.push({
      baseCurrency, quoteCurrency, direction: 'BASE_TO_QUOTE', requestedDate, effectiveDate,
      rate, sources, sourceTitles, receivedAt: receivedAt as number,
      status: rate !== null ? 'available' : 'unavailable',
      quality,
      freshness: deriveFreshness(effectiveDate, requestedDate, quality),
      carriedForward, issues
    });
  }

  return {
    provider: TRADE_NET_HISTORICAL_FX_PROVIDER, baseCurrency, requestedDate, requestedSource,
    receivedAt: receivedAt as number, rates,
    quality: deriveBatchQuality(rates, batchIssues),
    issues: batchIssues
  };
}
