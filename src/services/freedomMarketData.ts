import { fetchFreedomTradeNetQuoteStreamOnce, proxyFetch } from "./api";
import { normalizeCurrencyCode, normalizeMarketHistoryResponse, type MarketHistoryResult } from './marketDataContracts';
import { isRetryableMarketDataError, retryMarketDataRequest } from './marketDataRetry';

export interface FreedomQuote {
  symbol: string;
  price: number;
  previousClose: number | null;
  change: number | null;
  changePercent: number | null;
  sourceTimestamp: number | null;
  bid?: number | null;
  ask?: number | null;
  /** Provider-reported daily traded-unit count (TradeNet vol). */
  volume?: number | null;
  /** Provider-reported daily traded value in the quote currency (TradeNet vlt). */
  volumeValue?: number | null;
  /** Explicit currency supplied with the quote. */
  currency?: string | null;
  lastTradeTime?: string | null;
  utcOffset?: number | null;
  serverTime?: string | null;
  marketState?: string;
  raw: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstObject(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstObject(item);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of ["q", "quotes", "quote", "data", "result", "items", "securities"]) {
    if (record[key] && typeof record[key] === "object") {
      const nested = firstObject(record[key]);
      if (nested) return nested;
    }
  }
  return record;
}

function numeric(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (value === null || value === undefined || value === "") continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function normalizeFreedomQuote(payload: unknown, symbol: string): FreedomQuote | null {
  const record = firstObject(payload);
  if (!record) return null;
  const price = numeric(record, ["last", "lastPrice", "last_price", "price", "close", "c", "ltp", "last_trade_price"]);
  if (price === null || price <= 0) return null;
  const previousClose = numeric(record, ["prevClose", "previousClose", "previous_close", "closePrev", "pc", "prev_close", "pp"]);
  const suppliedChange = numeric(record, ["change", "changeAbs", "change_abs", "chg", "d"]);
  const suppliedPercent = numeric(record, ["changePercent", "change_percent", "changePct", "change_pct", "dp", "pcp"]);
  const change = suppliedChange;
  const changePercent = suppliedPercent;
  const timestampRaw = numeric(record, ["time", "timestamp", "lastTradeTime", "last_trade_time", "trade_time", "ltt"]);
  const sourceTimestamp = timestampRaw === null ? null : timestampRaw < 1e12 ? timestampRaw * 1000 : timestampRaw;
  const rawMarketState = typeof record.marketStatus === "string"
    ? record.marketStatus.trim().toUpperCase()
    : typeof record.marketState === "string" ? record.marketState.trim().toUpperCase() : "";
  const marketState = rawMarketState === "CLOSE" ? "CLOSED" : rawMarketState || undefined;
  return {
    symbol,
    price,
    previousClose,
    change,
    changePercent,
    sourceTimestamp,
    bid: numeric(record, ["bbp", "bid"]),
    ask: numeric(record, ["bap", "ask"]),
    volume: numeric(record, ["vol", "volume"]),
    volumeValue: numeric(record, ["vlt", "turnover", "volumeValue"]),
    currency: normalizeCurrencyCode(record.x_curr ?? record.currency),
    lastTradeTime: typeof record.ltt === "string" ? record.ltt : null,
    utcOffset: numeric(record, ["UTCOffset"]),
    serverTime: typeof record.acc_srv_tm === "string" ? record.acc_srv_tm : null,
    marketState,
    raw: payload
  };
}

function freedomSymbol(symbol: string): string {
  const normalized = symbol.trim().toUpperCase();
  return normalized.includes(".") ? normalized : `${normalized}.US`;
}

function createAbortError(reason?: unknown): Error {
  if (reason && typeof reason === 'object' && (reason as { name?: unknown }).name === 'AbortError') {
    return reason as Error;
  }
  const message = reason instanceof Error
    ? reason.message
    : typeof reason === 'string' && reason.trim()
      ? reason
      : 'Request aborted.';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

export async function fetchFreedomQuoteWebSocket(
  symbol: string,
  signal?: AbortSignal
): Promise<FreedomQuote> {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) throw new Error("A ticker symbol is required.");
  const ticker = freedomSymbol(normalized);
  if (!/^[A-Z0-9.^=-]{1,32}$/.test(ticker)) {
    throw new Error("Enter one valid TradeNet ticker symbol.");
  }
  if (signal?.aborted) throw createAbortError(signal.reason);

  let payload: unknown;
  try {
    payload = await fetchFreedomTradeNetQuoteStreamOnce(ticker, signal ? { signal } : {});
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    throw error;
  }
  if (signal?.aborted) throw createAbortError(signal.reason);
  if (payload === null) {
    throw new Error("TradeNet WebSocket quote snapshot was already requested for this ticker during this app session.");
  }

  const payloadRecord = asRecord(payload);
  if (
    !payloadRecord ||
    payloadRecord.ok !== true ||
    payloadRecord.source !== "authenticated_websocket" ||
    String(payloadRecord.symbol || "").trim().toUpperCase() !== ticker
  ) {
    throw new Error(
      typeof payloadRecord?.error === "string"
        ? payloadRecord.error
        : "TradeNet WebSocket did not confirm the requested production quote."
    );
  }

  const record = firstObject(payloadRecord.data);
  const returnedSymbol = record?.c ?? record?.symbol ?? record?.ticker ?? record?.code;
  if (
    typeof returnedSymbol === "string" &&
    returnedSymbol.trim().toUpperCase() !== ticker
  ) {
    throw new Error("TradeNet WebSocket returned a quote for a different ticker.");
  }

  const quote = normalizeFreedomQuote(payloadRecord.data, normalized);
  if (!quote) throw new Error("TradeNet WebSocket returned an unsupported quote payload.");
  return quote;
}

function findHistoryRows(payload: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object' || depth > 5) return null;
  const record = payload as Record<string, unknown>;
  for (const key of ['hloc', 'history', 'candles', 'items', 'rows', 'data', 'result', 'prices']) {
    const found = findHistoryRows(record[key], depth + 1);
    if (found) return found;
  }
  return null;
}

/** Fetches and normalizes the existing read-only daily TradeNet HLOC endpoint. */
export async function fetchFreedomHistory(
  symbol: string,
  options: {
    force?: boolean;
    signal?: AbortSignal;
    currency?: string;
    exchange?: string;
    assetType?: 'EQUITY' | 'ETF' | 'FUND' | 'INDEX' | 'FX' | 'CRYPTO' | 'OPTION' | 'FUTURE' | 'BOND' | 'UNKNOWN';
    startAt?: number;
    endAt?: number;
  } = {}
): Promise<MarketHistoryResult> {
  const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
  if (!normalized) throw new Error('A ticker symbol is required.');
  const ticker = freedomSymbol(normalized);
  if (!/^[A-Z0-9.^=-]{1,32}$/.test(ticker)) {
    throw new Error('Enter one valid TradeNet ticker symbol.');
  }
  const hasRequestedRange = options.startAt !== undefined || options.endAt !== undefined;
  if (hasRequestedRange &&
      (!Number.isSafeInteger(options.startAt) || !Number.isSafeInteger(options.endAt) ||
       (options.startAt ?? 0) <= 0 || (options.endAt ?? 0) <= (options.startAt ?? 0))) {
    throw new Error('A valid historical date range is required.');
  }

  const payload = await retryMarketDataRequest(
    () => proxyFetch(
      'freedom-history',
      {
        symbol: ticker,
        ...(options.startAt !== undefined ? { startAt: options.startAt } : {}),
        ...(options.endAt !== undefined ? { endAt: options.endAt } : {})
      },
      {
        ...(options.force ? { cache: 'no-store' as RequestCache } : {}),
        ...(options.signal ? { signal: options.signal } : {})
      }
    ),
    { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 }
  );
  const payloadRecord = asRecord(payload);
  if (!payloadRecord || payloadRecord.ok !== true) {
    throw new Error(
      typeof payloadRecord?.error === 'string'
        ? payloadRecord.error
        : 'Freedom TradeNet returned an invalid historical-price response.'
    );
  }
  const returnedSymbol = typeof payloadRecord.symbol === 'string'
    ? payloadRecord.symbol.trim().toUpperCase()
    : ticker;
  if (returnedSymbol !== ticker) {
    throw new Error('Freedom TradeNet returned history for a different ticker.');
  }

  return normalizeMarketHistoryResponse({
    symbol: returnedSymbol,
    provider: 'Freedom TradeNet',
    receivedAt: Date.now(),
    interval: '1D',
    currency: options.currency,
    exchange: options.exchange,
    assetType: options.assetType,
    points: findHistoryRows(payloadRecord.data)
  });
}

export async function fetchFreedomQuote(
  symbol: string,
  force = false,
  signal?: AbortSignal
): Promise<FreedomQuote> {
  const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
  if (!normalized) throw new Error("A ticker symbol is required.");
  if (signal?.aborted) throw createAbortError(signal.reason);
  const ticker = freedomSymbol(normalized);
  const payload = await retryMarketDataRequest(
    () => proxyFetch(
      "freedom-quote",
      { symbol: ticker },
      {
        ...(force ? { cache: "no-store" as RequestCache } : {}),
        ...(signal ? { signal } : {})
      }
    ),
    {
      attempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
      shouldRetry: (error) => !signal?.aborted && isRetryableMarketDataError(error)
    }
  );
  if (signal?.aborted) throw createAbortError(signal.reason);
  const payloadRecord = asRecord(payload);
  if (!payloadRecord || payloadRecord.ok !== true || payloadRecord.provider !== 'Freedom TradeNet') {
    throw new Error(
      typeof payloadRecord?.error === 'string'
        ? payloadRecord.error
        : 'Freedom TradeNet returned an invalid REST quote response.'
    );
  }
  const returnedSymbol = typeof payloadRecord.symbol === 'string'
    ? payloadRecord.symbol.trim().toUpperCase()
    : '';
  if (returnedSymbol !== ticker) {
    throw new Error('Freedom TradeNet returned a quote for a different ticker.');
  }

  const record = firstObject(payloadRecord.data);
  const quoteSymbol = record?.c ?? record?.symbol ?? record?.ticker ?? record?.code;
  if (typeof quoteSymbol === 'string' && quoteSymbol.trim().toUpperCase() !== ticker) {
    throw new Error('Freedom TradeNet returned a quote for a different ticker.');
  }
  const quote = normalizeFreedomQuote(payloadRecord.data, normalized);
  if (!quote) throw new Error("Freedom TradeNet returned an unsupported quote payload.");
  return quote;
}
