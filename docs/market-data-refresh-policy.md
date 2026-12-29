# Market-data refresh and cache policy

## Purpose

Reduce repeated external provider requests while preserving live quote behavior, last-known-good results, data provenance and account isolation. Research data must not be placed on the live quote or broker refresh cadence.

Market Insights historical price candles are provider data for on-demand visualization, not durable portfolio records. They are fetched when the user opens or refreshes the history view and are not copied into a separate device archive or encrypted Closed History. Durable portfolio history remains owned by the canonical portfolio snapshot, encrypted broker-execution/cashflow history, and broker-confirmed Net Assets observations; those records retain their existing persistence and synchronization contracts. Historical price-provider responses do not become accounting inputs merely because they are displayed. Broker-reported Net Assets observations are retained from the earliest valid portfolio/transaction inception date and stored in year-bounded v3 Durable Object partitions; the previous single-key series is migrated atomically on first read or write. This is financial account-report history, not a daily ticker-price archive.

## Resource windows

These are maximum automatic revalidation intervals, not polling schedules. A resource is requested only when an owning page or section needs it.

| Resource family | Fresh window | Shared Worker KV | Notes |
|---|---:|---:|---|
| Yahoo analyst targets, consensus and grades | 6 hours | Yes | Shared across Board, Market Insights and guest Cash Cushion |
| Yahoo bundled quoteSummary payload | 6 hours | Yes | One upstream response contains analyst, valuation, financial health, earnings-date, profile and supplemental price fields |
| Company news | 15 minutes | Yes | Successful, validated news feed only |
| Stocktwits | 5 minutes | Yes | Opt-in feed; normalized message snapshot |
| Finnhub earnings/dividend/split events | 3 hours | Yes | Key includes symbol and requested date range |
| Exchange holidays and schedules | 24 hours | Yes | Market status is separate and remains 15 seconds |
| Completed daily/weekly/monthly history | 24 hours | Yes | Only periods beyond their completion guard |
| Current or incomplete daily/weekly/monthly history | 5 minutes | No | Avoid freezing the still-forming candle |
| Intraday history | 5 minutes | No | Preserve interval responsiveness |
| Complete date-scoped historical FX | 24 hours | Immutable 1,095-batch archive plus 100-entry transient DO cache | Exact request identity and currency set; only complete same-date, source-provenanced batches are archived |
| Partial/unavailable historical FX | 1 minute / 3 minutes | Existing date-scoped DO cache | Short retry windows retained |
| Live quotes | Existing policy | Existing provider cache | User-selected 15/30/60-second cadence; Worker Yahoo quote cache remains 8 seconds |
| Broker balances, positions, orders and executions | Existing policy | Never | Existing account streams and bounded REST fallback remain authoritative |

The Yahoo quoteSummary endpoint returns a combined payload. The application caches it as one research response instead of splitting it into multiple upstream requests to force different field TTLs. Its embedded price values are supplemental research only; Portfolio Board and portfolio valuation continue to consume the existing live quote pipeline. No quote cadence, broker refresh cadence or financial formula is changed.

## Ownership

- `src/services/yahooDeepDataCache.ts` owns the browser's bounded per-symbol reuse and in-flight subscriber coordination. Its default research TTL is six hours, but Worker `freshUntil` metadata is authoritative when present.
- `src/services/marketInsightsProviders.ts` owns browser news and Stocktwits caches, normalization and consumer-scoped cancellation.
- `worker/providerResponseCache.js` owns bounded isolate-local response reuse and optional versioned KV persistence for public provider results.
- `worker.js` owns provider cooldowns, Retry-After and per-resource Worker cache policy.
- `worker/marketProxyRoutes.js` owns public news, sentiment, historical data and calendar request validation and normalization.
- `state-store.js` retains the date-scoped transient historical FX cache and a separate immutable archive (maximum 1,095 batches) for complete exact-date, source-provenanced rates. Partial/unavailable/carry-forward responses are never archived.
- `src/services/pageDataLoadingCoordinator.ts` continues to decide when page-owned resources are demanded. This policy does not add polling or background page subscriptions.

## Yahoo analyst data and stale behavior

The successful Worker fetch timestamp starts the six-hour fresh window. A normalized ticker key is shared across Portfolio Board, Market Insights and guest Cash Cushion. Page navigation, component remounts and ticker revisits reuse the same accepted data.

When Yahoo research refresh fails, the Worker may serve the previous validated result for up to 18 hours after the fresh window, with the original `fetchedAt` and explicit `freshness: "stale"`. The browser keeps that last-known-good result visible and retries local revalidation after five minutes. It does not advance the six-hour successful-fetch window using the time of the stale response.

Manual refresh requests a new validation pass but does not bypass the Worker shared freshness window. During a still-valid six-hour period the Worker returns the accepted result without contacting Yahoo. This deliberately preserves the provider request cap across page consumers and browser sessions.

## Worker KV boundaries and consistency

The Worker uses the already configured `PORTFOLIO_KV` binding. Cache keys use schema-versioned, SHA-256-hashed public resource identities; raw symbols are not exposed in KV key names. Cache envelopes contain `schemaVersion`, provider, `fetchedAt`, `freshUntil`, `staleUntil` and the validated public response.

Only public market-research/reference responses may be persisted. Never cache broker/account payloads, portfolio state, account IDs, user IDs, tokens, Gateway Secrets, provider credentials or SIDs. Never put in-flight Promises in module-global Worker state; Cloudflare request-lifetime rules require provider execution to remain request-local.

KV is eventually consistent and does not offer atomic global single-flight locking. Concurrent cold misses in different isolates can therefore issue duplicate upstream requests before a successful response is stored and observed. Per-isolate memory caching and browser in-flight coalescing reduce repeat work, but the system does not claim a strict global one-request guarantee for simultaneous cold misses. KV read/write errors fail open to the normal provider path; they do not invalidate an accepted in-memory result.

## Failure, provenance and validation

- Only validated successful provider responses advance freshness.
- Empty feeds are cacheable only where an empty array is a valid provider response; malformed snapshots and error objects are not cached as success.
- Provider Retry-After and cooldown remain authoritative.
- Stale data retains its original provider fetch time and is explicitly marked stale.
- Browser receipt time is not substituted for provider fetch time when cache metadata is available.
- Failed, partial or unavailable FX results retain their existing shorter retry windows.
- Cache failures do not erase local last-known-good data.
- Account switching clears browser session caches through the existing API cache reset boundary; public research values remain non-account-scoped.
- Quote and broker account data remain outside this cache.

The Worker cache tests cover KV reuse across independent cache instances, schema validation, hashed key identity, KV failure fallback and stale metadata. Service tests cover per-symbol reuse, TTL expiry, in-flight coalescing, manual refresh semantics, cancellation and stale Worker freshness deadlines.
