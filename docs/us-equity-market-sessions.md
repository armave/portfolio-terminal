# U.S. equity market sessions

## Scope

The client-side session calendar in `src/services/marketSession.ts` is used for the shared Market Status badge, its transition countdown, and closed-hours market-data request gating. It is a broad U.S. equities fallback in New York time. It is not an order-routing calendar, a guarantee that a broker accepts an order in every phase, or a replacement for venue-specific provider state.

## Schedule

The existing phases remain:

- Premarket: 04:00–09:30 ET.
- Regular session: 09:30 ET to the regular close (normally 16:00 ET).
- Postmarket: regular close to four hours later (normally 20:00 ET; existing early-close handling is preserved).

The December 6 start is the published Nasdaq rollout date and remains subject to exchange operational/regulatory readiness. Starting **Sunday, December 6, 2026 at 21:00 ET**, the fallback additionally recognizes an overnight phase from **21:00 ET to 04:00 ET**. The normal 20:00–21:00 ET maintenance pause remains closed. The overnight phase starts only when the following calendar date is a U.S.-equity trading date; the 00:00–04:00 segment belongs to that current trading date. This prevents an overnight session from being assumed for a holiday trade date. A later 21:00 start can open the following valid trading date after a full-market holiday.

The resolver uses the IANA `America/New_York` timezone through `Intl.DateTimeFormat`, so exchange-local Eastern Standard Time and Eastern Daylight Time are respected independently of the user's device timezone.

## Session identity and request gating

An overnight session is keyed to its associated trading date. For example, Sunday, December 6 at 21:00 ET through Monday, December 7 at 04:00 ET uses the key `2026-12-07:OVERNIGHT`. The closed interval from 20:00 to 21:00 ET remains closed; Friday night/weekend closures continue to share the next valid trading-date identity.

`createMarketRequestGate` caches only completed successful responses during fully closed intervals. Because `OVERNIGHT` is an open phase, it bypasses that closed-hours cache and allows normal provider refresh attempts. Existing exact-request deduplication, in-flight coalescing and retry-on-error behavior remain unchanged.

## Boundaries and financial semantics

The market-session resolver does not change `src/domain/tradingCalendar.ts`, which continues to provide date-only trading-day and projection milestones for financial planning. This change does not modify margin-interest accrual, commission calculations, trade-date accounting, settlement, FIFO, cashflows, or persisted portfolio state.

The TradeNet `markets` event remains the provider source. Schedule values `o`, `c`, and `dt` continue to be preserved raw because their units/timezone semantics are unverified. A mixed Nasdaq/NYSE provider report remains `MIXED`; the broad local calendar is a fallback/reconciliation aid and is not proof that every venue or instrument is tradable in every extended phase.

## External schedule references

- [Nasdaq 23/5 Trading Information Hub](https://www.nasdaq.com/23-5-trading)
- [Nasdaq Explains: What is 23/5 Trading?](https://www.nasdaq.com/newsroom/nasdaq-explains-what-is-23-5-trading)
- [Federal Register notice describing the overnight session and one-hour pause](https://www.govinfo.gov/content/pkg/FR-2026-11-30/pdf/2026-24293.pdf)
