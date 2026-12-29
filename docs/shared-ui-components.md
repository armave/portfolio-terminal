# Shared UI components and ownership

These components standardize presentation across desks without introducing a second owner for application state, financial data, synchronization, or notification lifecycle.

## ModalFrame

- **Component:** `src/components/ModalFrame.tsx`
- Provides the shared backdrop, dialog semantics, reduced-motion-aware transition, and close lifecycle for secondary workflow dialogs.
- The backdrop respects safe areas and contains its own overscroll. Dialog content remains independently scrollable in each caller.
- Callers provide a title and optional description through `ariaLabelledBy` / `ariaDescribedBy`. `useDialogFocus` remains the focus-entry, Escape, restoration, stacking and document scroll-lock owner; do not add another modal lifecycle or scroll-lock implementation.
- Current custom modal inventory: `ExitComparisonModal`, `BuyMoreModal`, `MarginIntelligenceModal`, `MarketDepthModal`, `MarginRiskOverviewModal`, `TrancheDetailsModal`, and `MarketNewsArticleDialog`. Keep all seven on `ModalFrame`; the controlled `AuthModal` remains mounted in `AppModalHost` and uses the same focus owner with its own state-driven CSS transition.
- `ModalFrame` owns the entry and exit transition for standard dialogs. It commits the closed pose before opening, uses a more visible upward slide on compact viewports, and supports `mobileMotion="sheet"` for bottom sheets. Do not layer another entrance animation on the backdrop or dialog. The authentication overlay has its own symmetric open/close transition because it stays mounted while `authOpen` changes.
- Respect `prefers-reduced-motion`: transitions are disabled when the user requests reduced motion. Do not force motion on those devices.
- Explanatory notes and caveats inside dialogs belong in `InfoTooltip` for short copy or `InfoDisclosure` / native `details` collapsed by default for longer copy. Keep concise status labels visible, but keep their explanations behind the affordance. Do not hide actionable errors, stale/incomplete data states, broker-feed warnings, or risk warnings that are necessary to interpret the displayed data.
- Browser-native `window.confirm` prompts used for account, backup/restore, cloud-replacement, and corporate-action confirmations are not app-rendered dialogs; the browser owns their layout and transitions. Keep those safety confirmations intact unless a separate product change explicitly replaces them with an accessible, stateful app confirmation flow.
- `StartupOverlay` and `ModalLoadingFallback` are status overlays (`role=status` / `role=alert`), not interactive dialogs. Keep their loading/recovery semantics separate from the modal transition contract.

- Keep the first view focused on the decision or task: show a small set of primary values, and place secondary metrics, diagnostics, and stress tables in native `details` disclosures collapsed by default. Retain the complete data and its labels; progressive disclosure changes presentation, not the underlying values or calculations.
- On phone-sized screens, prefer a contained, internally scrollable sheet for review dialogs rather than forcing every workflow to full-screen. Respect safe areas, retain a visible close action and at least 44px touch targets, and reserve full-screen layouts for content that genuinely needs the canvas.

## Cash Cushion derived view models

- **Module:** `src/features/cashCushion/presentation/cashCushionViewModels.ts`
- Contains deterministic transformations only: selection/enrichment of active tranche rows, normalized guest analyst ticker keys, guest stock card view models, and the displayed cash/margin funding ratio. Its related presentation contracts and Balance-specific components now live under `src/features/cashCushion/`; the app-wide desk coordinator remains in `src/components/` during this staged migration.
- It receives an already-selected portfolio snapshot and the latest accepted quote/analyst values. It does not subscribe to `PortfolioStore`, read local storage, fetch broker/API data, persist allocations, or own request lifecycles.
- Broker execution history reducers/listeners, guest-directory request generations, analyst fetch abort controllers, balance adjustments and allocation editor drafts remain owned by `CashCushionDesk` and its existing domain/services.
- Funding-ratio completeness rules remain unchanged: any unpriced non-zero tranche or a missing positive cash or margin side suppresses the summary instead of guessing a partial ratio.

## Margin workspace lazy presentation modules

The Margin workspace's independently opened presentation panels live in separate modules so loading quote metadata, section navigation, or the target-sale scenario does not pull the complete summary dashboard into the same eager module.

- `src/components/MarginMarketTools.tsx` owns the Market Tools presentation; it emits existing typed UI requests and reads market-session availability but does not own scenario or broker state.
- `src/components/MarginQuoteHeaderMeta.tsx` renders quote volume and provenance from canonical position state.
- `src/components/MarginSectionNavigation.tsx` owns the selected-ticker section navigation and scroll observation for its own navigation element.
- `src/components/MarginScenarioOutlook.tsx` renders the existing target-sale scenario using the shared `PortfolioHeaderMetric`.
- `src/components/PortfolioHeaderMetric.tsx` is the shared presentation primitive; it contains no portfolio state or financial calculation.

The application shell lazy-loads these panels independently. `SummaryMetricsGrid` retains the existing selectors, domain calculations, and canonical `PortfolioStore` subscription. Quote-price validity is a pure helper in `src/domain/quotePrice.ts`; moving it does not change accepted values or rounding.

## OperationActivityIndicator

- **Component:** `src/components/OperationActivityIndicator.tsx`
- **Current callers:** `CloudSyncIndicator`, `ClosedHistoryDesk`, and `CashCushionDesk`
- Renders an already-active operation as a compact or inline spinner with an optional visible label and accessible status announcement.
- The caller supplies the visibility state. Cloud sync, Balance account refresh, Balance execution-history loading/refresh, and Trades foreground requests retain separate state owners.
- Balance renders account-balance and TradeNet execution-history activity independently, so concurrent work is never mislabeled as one generic balance refresh.
- The component does not start requests, coalesce operations, subscribe to sync stores, or determine whether work has completed.
- Workspace activity callers share a 700 ms appearance delay and 650 ms minimum visible duration through `useDelayedActivityVisibility`. The lower-level hook default remains 400 ms for other callers.

## CloudSyncIndicator

- **Component:** `src/components/CloudSyncIndicator.tsx`
- **Current caller:** the application workspace header in `src/App.tsx`
- Presents the single global cloud synchronization state and last-confirmed timestamp. It remains distinct from broker stream, quote, and execution-history freshness.
- The Portfolio Health Center includes cloud conflicts/errors in its source-attention count and links to Settings for recovery, but does not repeat the full cloud status card or timestamp.

## DataQualityNotice

- **Component:** `src/components/DataQualityNotice.tsx`
- **Current caller:** the aggregate risk/valuation quality panel in `SummaryMetricsGrid`
- Renders a caller-classified quality state: current, provisional, incomplete, unavailable, stale, cached, error, or conflict.
- The owning feature determines the status from its validated domain result and supplies localized title/status copy.
- The component does not inspect quote timestamps, infer freshness, calculate reliability, change a valuation, or replace unknown values with zero.
- Existing ticker-level drilldowns and explanations remain owned by the feature.

## ToastViewport

- **Component:** `src/components/ToastViewport.tsx`
- **Current caller:** the application shell in `src/App.tsx`
- Renders typed app notifications consistently at desktop and mobile widths, preserving error alerts and polite status announcements.
- Dismiss controls use a 44px minimum touch target, and notification copy wraps long unbroken text without forcing horizontal overflow.
- `src/ui/notificationStore.ts` remains the owner of notification IDs, retention limits, automatic dismissal, and exit timers. The viewport does not schedule or mutate notifications.

## OfflineStatusBanner

- **Component:** `src/components/OfflineStatusBanner.tsx`
- Presents application connectivity states only: offline, reconnecting, or application-service unavailable.
- The offline message clarifies that only the application shell is cached and authenticated portfolio data still requires a connection. Application service availability does not imply broker connectivity, quote freshness, or cloud synchronization.
- The banner's retry action reuses the existing PWA connectivity runtime. It does not own sync state or cache authenticated data.

## Adoption and extension rules

1. Prefer these components when a desk needs the same operation-feedback, data-quality, or notification presentation.
2. Keep user-facing strings in the existing English/Russian localization dictionary; pass translated copy to the component.
3. Keep state and business decisions in their existing owners. Do not make a visual component responsible for network activity, retries, account identity, broker freshness policy, or financial calculations.
4. Preserve semantic distinctions between cloud synchronization, broker execution refresh, cashflow reconciliation, and local calculations.
5. Add focused component tests and update both locale dictionaries/parity tests whenever new user-facing copy is introduced.
