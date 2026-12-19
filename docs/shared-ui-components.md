# Shared UI components and ownership

These components standardize presentation across desks without introducing a second owner for application state, financial data, synchronization, or notification lifecycle.

## ModalFrame

- **Component:** `src/components/ModalFrame.tsx`
- Provides the shared backdrop, dialog semantics, reduced-motion-aware transition, and close lifecycle for secondary workflow dialogs.
- The backdrop respects safe areas and contains its own overscroll. Dialog content remains independently scrollable in each caller.
- Callers provide a title and optional description through `ariaLabelledBy` / `ariaDescribedBy`. `useDialogFocus` remains the focus-entry, Escape, restoration, stacking and document scroll-lock owner; do not add another modal lifecycle or scroll-lock implementation.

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
