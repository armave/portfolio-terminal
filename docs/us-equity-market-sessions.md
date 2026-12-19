# U.S. equity market sessions

## Scope

The local New York calendar in `src/services/marketSession.ts` supports quote-refresh request gating and the shared Market Status badge. During an eligible overnight window, the badge displays `OVERNIGHT` when TradeNet reports `CLOSED` or its status is missing/stale. Fresh non-closed TradeNet phases, including `MIXED`, remain authoritative. This is a local session-display overlay: the raw broker status is preserved, and the label is not an order-routing calendar, per-symbol venue determination, or guarantee that a broker accepts an order. The existing administrator-only Market Depth modal is available during the local overnight window as a read-only TradeNet probe; only a validated provider snapshot is shown as live.

## Schedule

The existing phases remain:

- Premarket: 04:00–09:30 ET.
- Regular session: 09:30 ET to the regular close (normally 16:00 ET).
- Postmarket: regular close to four hours later (normally 20:00 ET; existing early-close handling is preserved).

Starting **Sunday, December 6, 2026 at 21:00 ET**, the generic quote-refresh calendar recognizes an overnight interval from **21:00 ET to 04:00 ET** on eligible Sunday-through-Thursday nights. The normal 20:00–21:00 ET maintenance pause remains closed. The interval starts only when the following calendar date is a U.S.-equity trading date; the 00:00–04:00 segment belongs to that current trading date. The local window also supplies the badge's broad `OVERNIGHT` display phase when TradeNet still reports `CLOSED` (or has no fresh recognized status). A fresh TradeNet phase other than `CLOSED`, including `MIXED`, remains visible as reported. This presentation does not confirm that a particular broker or listing venue accepts overnight orders.

Nasdaq's November 20, 2026 Equity Trader Alert #2026-72 specifies a 03:55 ET end for the Nasdaq Stock Market Night Session, while Nasdaq's market-data readiness notice describes the direct overnight feed window through 04:00 ET. This app currently exposes a broad U.S.-equities session, not a per-symbol venue schedule; it uses 04:00 ET as the shared overnight boundary where the existing premarket phase begins, and does not represent Nasdaq's venue-specific five-minute handoff separately. Do not treat this broad status as a guarantee of Nasdaq order eligibility in those final five minutes. The same broad model does not claim that Nasdaq Texas, PSX, or Nasdaq options share the 23/5 schedule.

The resolver uses the IANA `America/New_York` timezone through `Intl.DateTimeFormat`, so exchange-local Eastern Standard Time and Eastern Daylight Time are respected independently of the user's device timezone.

## Session identity and request gating

The quote-refresh calendar keys the overnight request window to its associated trading date. For example, Sunday, December 6 at 21:00 ET through Monday, December 7 at 04:00 ET uses the key `2026-12-07:OVERNIGHT`. The closed interval from 20:00 to 21:00 ET remains closed; Friday night/weekend closures continue to share the next valid trading-date identity.

`createMarketRequestGate` caches only completed successful responses during fully closed intervals. The effective session comes from fresh recognized TradeNet market status first; `MIXED` and fresh premarket/regular/postmarket states never enter the fully closed cache. Provider status older than 15 minutes or implausibly future-dated falls back to the local New York calendar. Because the local `OVERNIGHT` window is treated as open for quote-refresh purposes, it bypasses the closed-hours cache and allows normal quote refresh attempts. This request-gating behavior is not broker market status or proof of trading availability. Existing exact-request deduplication, in-flight coalescing and retry-on-error behavior remain unchanged. Explicit/manual quote refresh bypasses the closed-session cache.

A healthy quote socket remains idle while the feed is quiet; absence of quote messages is not a reconnect signal when browser PONGs continue. If the quote socket closes during an effective full closure, reconnect attempts are paused and reevaluated using fresh provider status or the next local quote-refresh window. The next quote-refresh window is separate from the Market Status badge countdown: an eligible 21:00 ET overnight quote window can resume the feed before the local 04:00 ET premarket status transition. The same local window exposes the existing administrator-only Market Depth modal as a read-only probe. A live state still requires an actual validated TradeNet book; this does not establish that Freedom accepts orders or supplies depth for every security. A fresh provider `CLOSED` phase uses a bounded five-minute recheck; a fresh `MIXED` phase is never treated as fully closed.

## Freedom Broker extended-hours schedule

Freedom Broker's FAQ updated December 11, 2026 describes a broker schedule in Astana time (UTC+5), distinct from the generic New York exchange calendar:

| Astana time | Freedom ITS | Other US securities |
|---|---|---|
| 07:00–14:00 | Overnight; selected ITS symbols only; limit orders | No trading |
| 14:00–19:30 | Premarket; limit orders | Premarket; market orders may be submitted but are executed at the main-session open |
| 19:30–02:00 | Main session; limit and market orders | Main session; limit and market orders |
| 02:00–03:45 | Postmarket; limit orders | Postmarket; limit orders |
| 03:45–06:00 | Closed | Postmarket; limit orders |
| 06:00–07:00 | Break | Break |

OTC securities and options are limited to the main session. The 07:00 ITS start applies only to securities whose previous schedule began at 09:00; other ITS instruments retain their own instrument-specific start. The FAQ states that the extended schedule is in test mode and may be refined. It also documents US-holiday exceptions where ITS may continue trading while other US securities are closed.

Weekend ITS is a separate schedule: available listed symbols can trade Saturday and Sunday from 10:00 to 00:00 Astana time, and weekend trades belong to Monday's trading day. This is not the weekday Nasdaq overnight phase. Freedom says the US daylight-saving transition on March 14, 2027 shifts other US security sessions one hour earlier in Astana time and that ITS schedule changes will be announced separately.

The application does not currently ingest Freedom's authoritative per-instrument ITS trading-hours catalogue. It therefore cannot safely infer ticker eligibility or map every ITS/holiday/weekend schedule from the broad New York calendar. Overnight Market Depth is exposed as a best-effort, administrator-only, read-only probe during the app's generic New York overnight window. The modal reports live data only after receiving a validated TradeNet order-book snapshot; an unavailable/empty book is not zero liquidity and is not evidence of tradability. The existing quote trading-date partitioning is intentionally unchanged pending a venue-aware broker schedule.

Source: [Freedom Broker — Extended trading hours in the US market](https://fbroker.kz/en/faq/question/extended-trading-hours-in-the-us-market). See also [Freedom Broker — ITS trading hours](https://fbroker.kz/faq/question/what-are-the-trading-hours-for-its).

## Boundaries and financial semantics

The market-session resolver and `src/domain/tradingCalendar.ts` both interpret instants using the IANA `America/New_York` timezone when deriving a U.S.-equity calendar date. Calendar-date values used for date-only arithmetic are represented at UTC noon and advanced with UTC calendar operations, so the same market date is obtained on browsers and servers in different host timezones. This avoids host-local midnight and DST shifts in both session boundaries and projection rows.



The trading calendar includes the observed Juneteenth market closure beginning in 2022, when NYSE began observing the holiday. Earlier dates are not retroactively marked as exchange holidays. The calendar change affects U.S.-equity trading-day and projection-date classification only; it does not modify margin-interest accrual, commission calculations, trade-date accounting, settlement, FIFO, cashflows, or persisted portfolio state.

The TradeNet `markets` event remains the raw source for the shared status badge. The effective display preserves fresh recognized provider phases except that `CLOSED` is shown as `OVERNIGHT` while the eligible local New York overnight window is active; stale or unavailable status falls back to the local calendar, including its `OVERNIGHT` phase. The raw provider status and schedule values are not rewritten. Schedule values `o`, `c`, and `dt` remain raw because their units/timezone semantics are unverified. A mixed Nasdaq/NYSE provider report remains `MIXED`. The broad overnight label does not establish per-symbol venue/instrument tradability. Market Depth can be requested through the existing read-only modal, but actual availability remains dependent on TradeNet's instrument/session feed.

## External schedule references

- [Freedom Broker — Extended trading hours in the US market](https://fbroker.kz/en/faq/question/extended-trading-hours-in-the-us-market)
- [Freedom Broker — ITS trading hours](https://fbroker.kz/faq/question/what-are-the-trading-hours-for-its)
- [Nasdaq 23/5 Trading Information Hub](https://www.nasdaq.com/23-5-trading)
- [Nasdaq Equity Trader Alert #2026-72 — Global Trading Hours Schedule (November 20, 2026)](https://www.nasdaqtrader.com/TraderNews.aspx?id=ETA2026-72)
- [Nasdaq Data News #2026-8 — Direct 9:00 PM to 4:00 AM Market Data Access (September 24, 2026)](https://www.nasdaqtrader.com/TraderNews.aspx?id=DN2026-8)
- [Nasdaq Explains: What is 23/5 Trading?](https://www.nasdaq.com/newsroom/nasdaq-explains-what-is-23-5-trading)
- [Federal Register notice describing the overnight session and one-hour pause](https://www.govinfo.gov/content/pkg/FR-2026-11-30/pdf/2026-24293.pdf)
