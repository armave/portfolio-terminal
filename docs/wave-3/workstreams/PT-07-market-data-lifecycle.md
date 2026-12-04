# Wave 3 PT-07 — Complete instrument and market-data lifecycle

**Tracking issue:** #365 (follow-up to #335)  
**Merged client foundation:** PR #360  
**Dedicated branch:** feat/wave3-pt07-market-data-lifecycle  
**Target:** dev for client/domain; Worker-only changes deploy directly to main.

## Objective

Make instrument identity and provider data trustworthy across ticker changes, historical observations, multiple exchanges and relevant corporate/earnings/dividend events.

## Scope

- Maintain an auditable alias registry with effective dates for ticker rename, exchange migration, provider mapping and corporate-action identity. Historical records retain original instrument identity and effective mapping.
- Extend provider health/resilience to Freedom one-shot WebSocket quotes and remaining research endpoints: bounded TTL, coalescing, timeout/cancellation, retry/backoff, last-known-good fallback and explicit provider-health state.
- Complete typed provider registration and add at least one additional historical-price adapter beside Freedom daily history.
- Expand exchange calendars/session handling beyond US equities with exchange-local timezone, holidays, early closes and interval-aware freshness.
- Ingest typed earnings and dividend events with source, published/observed timestamps, event date, currency/amount and quality metadata.
- Add provider health/source/freshness details where users need to interpret current prices, chart history and upcoming events.
- Perform authenticated live broker/provider QA in an authorized environment. Record outcomes and timestamps without credentials/session tokens.

## Boundaries

- Existing PT-07 instrument, quote/history and FX contracts are the base; extend additively.
- Do not silently rewrite historical tickers, positions or transaction events after an alias/corporate action.
- Do not enable portfolio FX aggregation without validated historical rates and a complete pair/direction/source/time/quality contract.
- Keep market provider data separate from app-owned accounting facts.
- Worker-only changes are separate direct-to-main deployment commits; client integration stays in the dev PR.

## Dated historical FX reference — implementation state

The Worker-side read-only TradeNet cross-rate route, shared Durable Object quota/cache, and separate date-only normalizer are implemented on `main`. The client service adapter is delivered through the current `dev` PR. Each quote retains exact base/quote direction, requested date, actual effective date, source provenance, receipt time and quality. `N/A`/null stays unavailable; incomplete or conflicting rows remain partial/withheld. No daily date is coerced into an intraday observation timestamp.

Portfolio conversion and multi-currency performance aggregation remain deliberately **not implemented**. The upstream command was not successfully exercised by the connected MCP tool in this work session; live authorized provider QA and an appropriately bounded historical backfill source remain release gates.

## Acceptance criteria

- Historical instrument identity can be resolved for an effective date without rewriting source transactions.
- Provider outages preserve last-known-good values within a documented bound and expose stale/unknown health.
- All history points/events expose instrument, exchange, currency, source, observation/receipt timestamps and quality or explicit unknown states.
- Exchange session calculations use the correct exchange timezone, holidays and early closes.
- Earnings/dividend events are typed and distinguish scheduled, reported, estimated and unknown dates/amounts.
- No provider failure or malformed response can overwrite newer accepted values.

## Required tests and QA

Alias effective-date/ticker-change fixtures; corporate-action continuity; provider timeout/cancellation/retry/coalescing/backoff/stale fallback; out-of-order responses; historical series validation; exchange timezone/holiday/early-close boundaries; interval freshness; event corrections/duplicates/currency/missing dates; i18n and browser freshness states. Authenticated live provider QA is a separate manual release gate.

## Delivery and validation record

- The raw minified application entry bundle hard limit is **575,000 bytes**; the separate gzip limit remains **165,000 bytes**. Both limits are enforced by `scripts/bundleBudget.js` and covered by `src/ui/bundleBudget.test.ts`.
- Client implementation is delivered as one PR against `dev`; Worker/server-only calendar proxy and cache changes are committed directly to `main`.
- The client fails closed on missing, stale or mismatched exchange calendar status. History data remains available with freshness reported as `unknown` when calendar verification is unavailable.
- **Effective-dated alias ingestion (2026-12-02):** quote normalization resolves a registered ticker only when a valid provider observation timestamp can be mapped to the listing exchange's local calendar date by the existing exchange calendar. Daily historical-series normalization derives its identity date from the latest valid source price point's date marker and resolves the requested alias to the symbol active on that date. Receipt time, browser time and the user's timezone are never used as alias-date evidence. Missing/invalid timestamps or unsupported exchange calendars retain the ticker-derived identity without alias resolution.
- This integration supplies stable instrument identity and alias metadata; it does not rewrite historical price points, positions, transaction events, lots or closed trades. It does not infer exchange equivalence or provider-specific symbol mappings where the registry has no verified record.
- Authenticated live broker/provider QA remains a manual release gate; mocked CI is not evidence of live provider availability.
