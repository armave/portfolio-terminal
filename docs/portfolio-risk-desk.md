# Portfolio Risk & Stress desk

## Scope

The administrator-only Risk & Stress destination is a read-only view over the existing portfolio and broker snapshots. It does not add a financial store, alert journal, broker endpoint, Worker route, or persistence schema.

The Combined Portfolio summary provides a separately lazy-loaded, lightweight entry point. It uses the existing deterministic exposure engine but does not import the historical-provider registry, correction replay or stress-testing UI. The full desk is loaded only when selected, so historical-data requests are limited to the active desk lifecycle.

## Data ownership and snapshot adapter

\`src/features/risk/portfolioRiskSnapshot.ts\` adapts canonical \`PortfolioState.positions\`, cash-backed holdings, signed \`balance\`, \`cashCushion.freeCash\`, accepted broker balance currency, and quote metadata to the deterministic \`src/domain/portfolioRisk.ts\` calculation contract.

- \`PortfolioState.positions\` remains canonical. The legacy \`holdings\` projection and broker aggregate position quantities never replace app-owned quantities or cost basis.
- Positive signed balance and \`freeCash\` use the existing portfolio-valuation contract. Negative signed balance remains margin debt.
- Every non-zero holding requires a positive price and a verified quote currency. Currency is taken from the accepted quote metadata or an unambiguous broker position currency. Conflicting quote/broker currencies and missing currencies fail closed.
- Multiple broker balance currencies are not collapsed into one capital total. They remain unavailable to the adapter until a valid multi-currency capital contract exists.
- Quote freshness reuses the application's shared quote classifier with provider observation time, the configured refresh interval, market session and explicit delay/cache metadata. Client receipt time is never substituted for provider observation time or used to promote an old quote to fresh.
- Missing or invalid prices, cash, debt, balance, or currency make the affected risk snapshot unavailable. Stale, delayed, unknown-time, or incomplete broker/quote inputs remain provisional.
- The current portfolio contract does not expose a verified broker account identifier or eligible collateral/maintenance requirements. The adapter does not invent these. Broker-specific maintenance/stop-out margin results therefore remain unavailable when identity/collateral are required.

The adapter is pure with respect to portfolio state: it does not mutate or persist the input.

## Exposure and concentration

The desk presents currency buckets separately, with long/short/gross/net exposure, calculated equity, leverage and debt-to-gross-exposure ratios where the engine can provide them. The debt/gross-exposure ratio is an app-side descriptive ratio, not broker-reported margin utilization, buying power or liquidation capacity.

Concentration is calculated by the existing deterministic engine, ranked by absolute market exposure and grouped by currency. Sector classifications are shown only when supplied; unclassified records are not guessed.

No cross-currency total is shown without an explicit, timestamped FX conversion contract.

## Historical risk and request lifecycle

When the Risk desk mounts, it requests daily market history for up to eight holdings with verified instrument currency. Candidates are ranked within each currency bucket, and the bounded request list is selected round-robin across currencies so unlike nominal currency values are never compared. The requested window is one year and the provider registry retains its existing Finnhub/TradeNet fallback behavior.

Responses are mapped using provider observation timestamps and existing history normalization. Existing user-recorded market-history corrections are replayed through \`applyMarketHistoryCorrectionsToResult\`; a correction conflict downgrades the series to partial/review-required. The UI uses the existing volatility, maximum-drawdown, historical downside-loss and exact timestamp-aligned correlation functions, plus a read-only drawdown sparkline.

Historical risk requires at least 20 valid daily returns. Partial or stale series remain provisional; insufficient or invalid data is unavailable. Correlation does not interpolate missing dates and requires at least 20 exactly aligned return observations in the same currency.

Requests are bounded to eight instruments and are aborted when the desk unmounts or the instrument/correction request set changes. Risk is excluded from the automatic page-aware quote, broker and checkpoint refresh schedule; its historical loader is explicitly on-demand and does not write financial state.

## Stress testing

The stress lab applies explicit percentage shocks to selected canonical holdings through \`calculateRiskStressScenario\`. A baseline shock can be overridden per holding. The calculation is deterministic and immediate and does not mutate portfolio state.

The current price-shock engine requires all supplied capital and positions to use one currency. Cash and debt are held constant. Trading costs, taxes, market liquidity, slippage, FX translation, forced liquidation and probability are not modeled. Results are not broker liquidation prices, forecasts or guarantees.

## Permissions and localization

The Risk destination and Combined preview are rendered only for administrator sessions. Guest navigation and server-side guest projection APIs are unchanged; no administrator broker data is requested by the guest path.

All new static user-facing strings are included in the English/Russian i18n parity tests. The screen uses responsive grid/table layouts, semantic headings and table headers, keyboard-operable inputs/buttons and visible focus states.

## Validation

Focused adapter tests cover canonical state mapping, signed cash/debt, data-quality propagation, currency rejection, quote/broker currency conflicts, missing account identity, history target selection, source timestamps, deterministic shocks and no input mutation. Navigation, page-resource mapping, localization, renderBoard and lazy-loading tests cover the new destination. The full repository CI suite remains the merge gate.
