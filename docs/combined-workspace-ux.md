# Combined Margin workspace UX contract

The Combined Margin workspace presents current portfolio condition before hypothetical analysis.

## Portfolio Health Center

The administrator Combined workspace includes a compact Portfolio Health Center above the portfolio metrics. It reports TradeNet private account-stream readiness, quote freshness across tracked Margin and cash holdings, provider-confirmed REST execution-history refresh time, and encrypted cloud workspace status as separate source signals. A cached history snapshot is not presented as a provider-confirmed refresh; a live account stream requires validated portfolio and orders events; missing or stale quote evidence remains qualified.

The Review broker activity action opens the existing read-only reconciliation section in Trades. It does not resolve findings, write financial state or add a second reconciliation owner. See Portfolio Health Center UX for the source contracts.

## Headline and scenarios

The headline KPI order is account equity, Margin position market value, gross unrealized P&L, margin debt and margin risk. Net return at targets and the post-sale balance-floor horizon remain in Scenario outlook. Gross unrealized P&L is not net of commissions, financing, taxes or future sale costs.

## Position comparison

Portfolio positions compares ticker, shares, average entry, last price, market value, gross unrealized P&L, return, Margin weight and target price. Ticker, market value, gross P&L, return and Margin weight can be sorted. Selecting a ticker navigates to its existing Margin page.

The Tranches action opens a read-only view of the saved lots. Desktop uses a centered table with compact column labels; mobile switches to labelled lot cards so dates and financial values remain readable without horizontal scrolling. The view preserves unavailable quantity, price, cost-basis and commission values rather than replacing them with zero, and it does not mutate portfolio state.

Margin weight is calculated only when every displayed open position has a usable market value. It is the share of tracked Margin-position market value, not total account holdings or broker buying power. Missing quotes or incomplete open-lot cost basis remain unavailable, not zero. Desktop/tablet uses a keyboard-scrollable table with a sticky ticker column; mobile uses labelled position cards.

## Single-ticker Margin view

The ticker-specific Margin view leads with the selected position's open shares, last available price, market value and gross unrealized P&L. The ticker header does not repeat the share count already shown in the Open Shares metric. The ticker identity line shows the daily move as percent plus the provider-reported absolute USD change when the quote explicitly confirms USD currency. If the absolute change or its USD currency is unavailable, the dollar component is omitted rather than inferred. Provider-reported USD turnover remains visible beside the symbol and daily move when available. Quote source and freshness are hidden by default and revealed in a compact popover when the daily-move control is clicked. The popover shows the provider, freshness classification and the application's last successful quote fetch time; provider observation timestamps are never displayed as quote-fetch time. The popover closes on outside click or Escape. The ticker, daily move and turnover are centered horizontally as one group within the identity segment, remain on one horizontal line when the segment has sufficient width, and wrap naturally while staying centered on narrower layouts. The daily move appears once beside the ticker and is not repeated in the lower summary. When no usable quote or complete cost-basis percentage is available, the corresponding market value or gross unrealized result remains unavailable rather than being displayed as zero.

Position Basis retains invested amount, average entry, fees, accrued margin interest and the existing read-only **Tranches** dialog. The dialog continues to use the saved lots and broker-resolved quantities with its responsive desktop/mobile presentation and focus restoration.

The single-ticker Margin view does not add a separate input-quality or quote-provenance card. Quote freshness remains attached to Last Price, and incomplete or unavailable allocated risk inputs continue to be explained on the Allocated Position Risk surface. Missing or stale inputs remain unavailable rather than being displayed as zero.

Risk and financing estimates are presented separately from the position's own market facts. Single-ticker figures allocate account-level cash and debt by the existing invested-cost weight; they are application estimates, not broker-reported per-position margin or buying power. The allocation weight is shown only when every open Margin position has valid saved lots whose quantities reconcile to recorded open shares. If any open position has missing, malformed or mismatched cost basis, allocated equity, allocated debt and position-risk estimates are unavailable rather than zero. The selected position's own gross P&L also remains unavailable when its own open lots do not reconcile to recorded shares. The Margin AI Review reuses the same selected-ticker allocated-risk inputs as the ticker header. When that existing estimate is Elevated, the deterministic review includes a position-scoped finding with its data-quality and collateral provenance; it remains unavailable when the required allocation basis, balance/free-cash inputs or market data are incomplete. Portfolio-wide reviews retain account-level risk context and do not relabel it as ticker-specific.

The selected ticker's risk surface is titled **Allocated Position Risk** and its overview labels allocated equity, cash and debt explicitly; the Combined surface retains **Account Equity Health**. The main ticker KPI carries the concise position-risk status, while the gauge focuses on thresholds and buffers. Quote freshness, position cost-basis completeness, portfolio allocation-basis completeness, account-balance quality and free-cash availability are surfaced together. The remaining Position Basis, invested amount and fees/accrued-interest summary uses two columns on wide screens and stacks within narrow health columns after the standalone quote context is removed.

The in-page navigation links to Overview, Risk, Actions, Projections and Research. It remains sticky during scrolling, highlights the section in view, keeps the active mobile item horizontally visible, and scrolls to anchor targets with safe offsets. Hover, pressed and focus feedback changes immediately without a blur-backed sticky surface or animated tab transitions; keyboard focus remains visible. Desktop/tablet navigation remains a compact single row; narrow screens retain horizontal touch scrolling instead of wrapping.

The post-sale balance-floor horizon is labelled **Time to balance floor** and appears at the top of the Projections workspace before its date table. It remains a target-price sale scenario after modeled sell commission and daily margin interest—not a current risk reading or net-P&L breakeven. These are presentation and input-completeness guards only: the view reuses existing deterministic formulas and allocation inputs. It does not change financial formulas, saved lots, or canonical `PortfolioState.positions`.

## Risk data quality

The Combined page shows Current, Provisional estimate, Incomplete or Unavailable status, affected Margin quote tickers, stale/delayed/unknown quote counts and a direct Balance destination when cash holdings are unpriced. Existing Margin Risk Overview assumptions and source attribution remain authoritative; configured collateral is not presented as broker-confirmed.

## Research context

Market Insights has a separate research ticker selector in Combined view. It uses the existing selectedTicker preference and does not change the active Combined desk. Company research remains ticker-scoped; AI Portfolio Review remains portfolio-wide.

## Market Insights refresh and recovery

Market Insights remains ticker-scoped. News, fundamentals, earnings events, analyst data and optional daily history keep their own request and source boundaries. A failed refresh must not clear a previously loaded same-ticker earnings-events or daily-history snapshot; the last successful result remains visible with an explicit refresh-failed notice. A ticker change must not display the previous ticker's snapshot.

Event receipt time remains separate from provider observation/publication time. A receipt timestamp is not relabelled as an observation timestamp. News and Stocktwits retain their existing refresh timestamps and stale notices. These presentation changes do not change provider selection, request cadence, saved corrections, portfolio valuations or P&L.

## Progressive disclosure

Risk & financing remains visible. Account-wide Performance history is collapsible on Combined and every administrator ticker-specific Margin desk; its preference is stored as an allowlisted device preference in the active account storage scope, outside financial portfolio state and cloud accounting. It remains hidden on Balance, Trades and Settings, and for guests. Projections and Market research remain visible in the workspace; Market Insights mounts for the active workspace so its News tab and ticker-scoped research are available without a disclosure action.

All new user-facing text is localized in English and Russian. The implementation does not change existing margin formulas, accounting semantics, permissions, broker API behavior or canonical PortfolioState.positions.


## Company news quantity

The Market Insights News tab defaults to showing 3 articles. Users can select a visible count from 3 through 10. This is a presentation-only limit applied to the loaded response; it does not change provider requests, cached data, or refresh behavior.


## Actionable health and workspace entry points

The Portfolio Health Center keeps stream readiness, quote freshness, execution-history confirmation and cloud synchronization as separate source signals. When a source needs attention, its card offers a direct route to the existing Balance, Trades or Settings workflow; the read-only **Review broker activity** action remains the entry to reconciliation. A compact attention summary counts affected sources without combining them into a misleading overall connectivity state.

The workspace header offers the existing role-scoped **Sync** operation to administrators and guests. It uses the shared manual-sync event owner, prevents duplicate clicks while that request is pending, and does not enable the action during an administrator cloud-revision conflict. The Cloud indicator uses plain-language state labels and shows the age of the last confirmed save.

The Combined empty state distinguishes cash-only holdings, a not-yet-loaded first broker snapshot, a failed/stale refresh and a confirmed empty accepted snapshot. Balance and backup import remain separate actions. Missing or unconfirmed broker data is not treated as an empty portfolio.

## Cross-device refinement

The Combined headline keeps account equity as the full-width first metric, then presents margin-position value, gross unrealized P&L, margin debt and margin risk in a four-column supporting group on wide layouts. The ticker-specific facts card is visually separated from the account-allocated risk estimate section. These layout changes reuse the same domain outputs and keep unavailable values as unavailable.

The position comparison keeps the keyboard-scrollable desktop table and labelled phone cards. Phone users now have a touch-sized sort selector and direction control backed by the same sort state and ordered rows as the desktop column headers; unavailable sort values retain their existing ordering behavior. The Portfolio Health Center source cards keep separate source status and recovery actions, with consistent card height and touch-sized actions. No combined source status is introduced.
