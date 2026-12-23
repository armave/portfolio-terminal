# Performance data-quality visibility

This note documents the read-only source-quality and history-readiness indicators added to the Portfolio Performance panel and Portfolio Health Center.

## Portfolio quote-quality breakdown

The Health Center presents counts from the existing quote-freshness summary: fresh, stale, delayed, unknown, and unavailable. It does not recalculate quote freshness or change refresh policy. An unknown observation timestamp is not evidence that a quote is fresh. Missing or unavailable source information remains in its own category rather than being treated as a current quote or as zero.

## Performance history readiness

When the performance report is unavailable, the panel shows:
- the number of valid stored valuation observations;
- the number of those observations marked provisional; and
- whether any stored observation confirms a complete broker cashflow-history baseline.

These are readiness diagnostics, not performance results. A baseline-presence indicator alone does not establish continuous history. The existing minimum-observation, verified cashflow-coverage, continuity, currency, and calculation gates still determine whether return and profit values can be shown. Unavailable return figures remain suppressed.

## Broker Net Assets chart coverage

The Net Assets chart plots only actual broker report observations. Its plotted x-domain is clamped to the first and latest broker observation within the selected period, while the selected calendar/range bounds are shown separately. A selected period that begins before the first available broker observation therefore does not stretch a short sample across an empty year or imply that an observation exists at the selected endpoint. The available-data dates remain the authoritative observation window. No provisional app-derived valuation, interpolation, or missing-date zero is added to the broker chart.

## Source coverage

When a report is available, the represented start/end dates and observation count are shown together as a distinct period summary above the source details. A provisional report receives an explicit caution beside the return metrics; the underlying readiness and calculation gates remain unchanged. Source coverage describes the latest usable valuation snapshot and the quality mix across the usable history. It includes priced/unpriced holding counts, provider identity, cashflow-baseline completeness, and observation-quality counts.

Provider observation time and client receipt time are separate facts. A missing provider observation time remains unavailable even when a client receipt time exists; receipt time must not be interpreted as market observation freshness.

## Monthly trend visualization

The Combined workspace trend chart is a presentation of the existing monthly performance series. It plots cumulative monthly returns from the report without recalculating returns, smoothing values, interpolating missing periods, or introducing another performance engine. It shows up to the latest 12 available monthly observations; the existing monthly table remains the numerical reference.

The chart is omitted when fewer than two finite monthly observations are available or the monthly series is unavailable. Provisional report status remains visible alongside the chart. On narrow viewports the chart retains a readable minimum plot width in a keyboard-accessible horizontal scroll region rather than compressing labels into an unreadable strip. The zero-return baseline is included in the visual range so positive and negative values retain an interpretable reference. No new portfolio observations are written and no history is synthesized.

## Financial and persistence boundaries

These indicators do not change XIRR, linked Modified Dietz, attribution, fee treatment, FIFO, margin interest, cash/debt interpretation, historical FX, benchmark behavior, or any other financial formula. They do not write portfolio state, alter the canonical `PortfolioState.positions`, post cash, or write back to a broker. They do not introduce a persisted schema change or convert missing, stale, provisional, or unavailable data into zero.

The implementation is a client-side presentation and report-metadata enhancement. It is not a live-broker acceptance result, a production security certification, or activation of independent tenant financial data.
