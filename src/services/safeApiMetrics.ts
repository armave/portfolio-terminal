const SAFE_API_METRIC_NAMES = new Set([
  'provider_request',
  'provider_failure',
  'stale_fallback',
  'cache_hit',
  'inflight_dedup',
  'stream_snapshot_cache_hit',
  'provider_fallback',
  'broker_portfolio_source',
  'broker_orders_source'
]);

const SAFE_API_METRIC_PROVIDERS = new Set(['yahoo']);
const SAFE_API_METRIC_OPERATIONS = new Set([
  'quote_batch',
  'deep_data',
  'yahoo_quote',
  'freedom_quote',
  'freedom_portfolio',
  'freedom_active_orders',
  'freedom_cashflows'
]);
const SAFE_API_METRIC_CACHES = new Set(['yahoo_quote', 'freedom_cashflows']);
const SAFE_API_METRIC_SOURCES = new Set(['websocket_snapshot']);
const SAFE_API_METRIC_TRANSPORTS = new Set(['websocket_snapshot', 'rest']);

export interface SafeApiMetricEntry {
  type: 'api_metric';
  metric: string;
  provider?: string;
  operation?: string;
  cache?: string;
  source?: string;
  from?: string;
  to?: string;
  durationMs?: number;
  success?: boolean;
}

/**
 * Build a low-cardinality browser API metric.
 *
 * Tickers, account identifiers, request arguments, provider messages, prices,
 * amounts, counts and arbitrary caller fields are intentionally excluded.
 */
export function createSafeApiMetricEntry(
  metric: string,
  details: Record<string, unknown> = {}
): SafeApiMetricEntry {
  const safeMetric = SAFE_API_METRIC_NAMES.has(metric) ? metric : 'unknown';
  const entry: SafeApiMetricEntry = { type: 'api_metric', metric: safeMetric };
  if (safeMetric === 'unknown') return entry;

  if (typeof details.provider === 'string' && SAFE_API_METRIC_PROVIDERS.has(details.provider)) {
    entry.provider = details.provider;
  }
  if (typeof details.operation === 'string' && SAFE_API_METRIC_OPERATIONS.has(details.operation)) {
    entry.operation = details.operation;
  }
  if (typeof details.cache === 'string' && SAFE_API_METRIC_CACHES.has(details.cache)) {
    entry.cache = details.cache;
  }
  if (typeof details.source === 'string' && SAFE_API_METRIC_SOURCES.has(details.source)) {
    entry.source = details.source;
  }
  if (typeof details.from === 'string' && SAFE_API_METRIC_TRANSPORTS.has(details.from)) {
    entry.from = details.from;
  }
  if (typeof details.to === 'string' && SAFE_API_METRIC_TRANSPORTS.has(details.to)) {
    entry.to = details.to;
  }
  if (typeof details.durationMs === 'number' && Number.isFinite(details.durationMs) && details.durationMs >= 0) {
    entry.durationMs = Math.min(60_000, Math.round(details.durationMs));
  }
  if (typeof details.success === 'boolean') entry.success = details.success;
  return entry;
}
