# Page-aware data loading and synchronization

## Status

Implemented as client-side orchestration using a new read-only, role-scoped startup bundle plus the existing encrypted portfolio/history endpoints, guest-projection boundaries, broker request owners, and account-scoped local persistence. The bundle adds no persistence schema or independently writable financial fragments.

## Ownership

- `src/services/pageDataLoadingCoordinator.ts` owns the map from active page/section to required resource domains, per-session freshness, in-flight coalescing, and startup/navigation/scheduled/visibility demand.
- `src/services/portfolioAutoRefresh.ts` delegates automatic timer and visibility work to the active-page coordinator when configured. Its existing comprehensive `refreshNow()` path remains the explicit Manual Sync implementation.
- `app.ts` composes resource loaders and captures the active account-session generation before work.
- `src/App.tsx` emits typed page-demand events after authenticated navigation. Section owners request additional domains when opened.
- `PortfolioStore` remains the sole canonical portfolio-state owner; `PortfolioState.positions` remains canonical.

## Page requirements

| Role | Page | Required remote domains |
|---|---|---|
| Admin | Combined | Quotes, portfolio checkpoint; broker account uses its own Balance/reconciliation demand |
| Admin | Balance / Cash Cushion | Quotes, broker account, portfolio checkpoint |
| Admin | Instrument desk | Quotes, portfolio checkpoint |
| Admin | Trades | Broker execution history plus Closed History/cashflows |
| Admin | Settings | None during background navigation/scheduled refresh |
| Guest | Balance / Cash Cushion | Guest projection, then assigned quotes |
| Guest | Guest History | Guest projection |
| Guest | Settings | None during background navigation/scheduled refresh |

Section demand is narrower: Cash Activity requests the Trades history domain; broker reconciliation requests broker account/history; Performance reads the accepted portfolio snapshot and does not require a separate remote fetch. Market Insights and Settings retain their internal tab/disclosure-specific loaders.

## Startup delivery and PWA update discovery

The browser entry in `src/main.ts` mounts the recovery-capable Preact/PWA shell and arms its bounded watchdog, then immediately starts downloading the root orchestration module (`app.ts`) through the existing dynamic `import('../app')`. The import remains out of the static entry graph. Runtime initialization is still deferred until after first paint and the PWA-safe waiting-worker decision, so a staged service worker can activate and reload before the prepared application is initialized. The API/Worker origin is preconnected from `index.html` to reduce connection setup on the authentication critical path.

During read-only preparation, `GET /api/auth/startup-bundle` validates the bearer session once inside `PORTFOLIO_STATE_DO`. Administrators receive only their public user, shared cloud encryption key, encrypted owner-state envelope and its revision; guests receive only their public user and their own decrypted, server-filtered guest projection/ledger. The route is `Cache-Control: no-store`, uses the same IP-edge limiter as `/api/auth/me`, and places guest calls in the same per-account rate-limit bucket as `/api/auth/me`. Internal principal headers used for the guest limiter are stripped by the Worker before forwarding. Invalid/expired sessions retain the `/api/auth/me` 401 behavior. During rolling deployments, 404/405 responses transparently fall back to the existing identity plus role-specific key/state or guest-projection endpoints.

An administrator startup may include the optional `stateRevision` hint only when a local accepted-snapshot marker for the same credential fingerprint exists. The Durable Object compares that hint with the current record manifest and, on an exact revision match, returns the public identity/key plus revision metadata without the encrypted state body. After the account-scoped IndexedDB workspace activates, the client recomputes the SHA-256 fingerprint of the current local cloud projection and rechecks session freshness. Only an exact credential, revision, and local fingerprint match may reuse the hydrated snapshot. A missing/ambiguous marker, fingerprint mismatch, changed revision, invalid record metadata, or failed local digest falls back to the full authenticated startup state payload and the existing decrypt/schema-validation/commit path. A stale hint is never accepted as state, and the server does not use a client revision to authorize or select another account's record.

The response remains token-scoped in memory until `publishCurrentUser()` activates and hydrates the correct account-scoped IndexedDB partition. Immediately after that identity boundary (and before the remaining desk setup), startup invokes the existing admin cloud-pull or guest-projection hydrator so bundle application overlaps synchronous desk initialization. The admin envelope is passed through the existing cloud decrypt, portfolio schema validation, canonical store commit, revision acceptance, history migration and conflict handling; it is not written directly to the store. Because account changes intentionally clear the previous encryption-key cache, the bundled shared key is primed again only after the new identity has activated. Guest bundles enter the existing guest projection hydrator and never expose administrator cloud state or key material.

As soon as the prepared role/target view is known, `preloadDeskChunks()` starts downloading the active desk's still-lazy modules in parallel with IndexedDB hydration. After local workspace hydration, the actual restored view is checked again to prevent a stale cloud hint from preloading the wrong desk. Initial admin quote-only loading begins from locally restored tracked symbols while the bundled cloud snapshot is applied; if the accepted snapshot adds symbols, only those delta symbols receive a targeted quote request. Cloud-write suppression and full workspace/PWA readiness remain gated until snapshot application and existing history/encryption migration work settle.

PWA update discovery is non-blocking. Startup may apply a worker that is already staged, but it does not wait for the service worker's network update check. A worker discovered later remains staged and is handled by `pwaSafeUpdateRuntime`; activation remains gated on the startup overlay being dismissed, initial workspace synchronization settling, a visible tab, no active editor/dialog/cloud write, and confirmation that this is the only app client. This preserves the existing safe-update and cross-tab behavior without placing network update discovery on the critical startup path.

## Freshness and failure semantics

- The first post-snapshot startup pass requests only quotes for the restored page. Broker/history/checkpoint work waits for the existing full workspace-ready gate.
- Quotes and dependent portfolio checkpoints follow the selected role interval.
- Broker account snapshots, Closed History/cashflows, and guest projections use independent 60-second freshness windows.
- Navigation reuses accepted data while its freshness window is valid; returning to a visible tab forces active-page revalidation.
- Guest projection is applied before quotes for its newly assigned ticker set.
- AI Margin Intelligence's explicit Refresh action forces the Balance data domains before starting a new review: administrator broker-account data and quotes, or the guest's assigned projection followed by quotes. It bypasses the normal resource freshness window but reuses the coordinator's account/session coalescing and last-known-good behavior. For administrators, the account read explicitly requests a new bounded REST snapshot even when the live account stream already has a snapshot; a newer validated stream event arriving during that request remains authoritative. Routine scheduled refreshes remain stream-first. This refresh trigger never writes a portfolio checkpoint; only after all required inputs refresh successfully does the app regenerate the review with forced news and revalidate the resulting evidence against the accepted canonical store snapshot.
- Requests are coalesced per authenticated account/session generation and resource domain. Compatible requests share work; a forced `refresh` never inherits weaker in-flight navigation or scheduled work. It waits for the weaker request to settle, rechecks the captured session generation, then starts its own forced load. Concurrent explicit refreshes coalesce with one another, while weaker demand may join an already-running forced refresh.
- Failed requests do not advance freshness; the next demand retries.
- A previous session generation cannot mark a current resource fresh.
- Page navigation fetches required resources but does not create a portfolio cloud record as a side effect. Portfolio checkpoints run on scheduled/visibility refreshes after accepted primary data, and durable mutations/Manual Sync retain their existing write owners. Every checkpoint still passes through the canonical store fingerprint, encryption, revision, idempotency, startup-write gate, and conflict handling.
- After a successful portfolio write returns an explicit cloud revision, the client refreshes its account-scoped startup reuse marker using a SHA-256 fingerprint of the accepted encrypted-snapshot projection. The next startup can validate that marker with authenticated `HEAD /api/state` and skip the large encrypted GET/decrypt only when both the cloud revision and current local fingerprint still match. The Worker and Durable Object expose this metadata-only probe for the exact state and history record routes; it returns only the revision ETag and no body, remains administrator-authenticated, and rejects guest access. Unversioned writes never advance the marker; the marker contains no portfolio payload or credential, and account/session guards plus monotonic revision checks prevent stale asynchronous cache work from replacing a newer accepted marker.
- A cold administrator pull starts the shared cloud-key lookup before requesting the encrypted `/api/state` payload. Key preparation shares the same in-flight promise as encryption/decryption, so the later decrypt waits only for any remaining key work rather than starting a second sequential request. A failed key lookup still fails the encrypted pull and preserves the existing local snapshot.
- Legacy embedded execution history/cashflows are migrated using authenticated `HEAD /api/history` first. A confirmed revision-zero 404 allows the existing revision-checked history write without a preliminary body GET. A 200 avoids downloading the history body during portfolio startup, but does **not** mark migration complete: the legacy rows remain eligible for outgoing portfolio snapshots until the dedicated history record is actually decrypted or successfully written by the history owner. Missing/invalid metadata and unsupported HEAD behavior fall back to the existing full GET/decrypt/validate path. The accepted-snapshot reuse marker stays cold while this migration is deferred.
- Legacy-encryption migration writes deliberately do not advance the marker before their separate authenticated read-back verification completes. The cache remains an optional optimization: missing metadata, digest/storage failure, changed local state, changed cloud revision, or a failed probe falls back to the existing full validation path.
- Leaving a page stops its scheduled domain refresh. In-flight requests may finish only under their existing session guards.

## Market research freshness

Market Insights keeps relatively static research separate from page-aware live quote and broker synchronization. The shared Yahoo deep-data cache is keyed by normalized ticker and reused by Portfolio Board, Market Insights and guest Cash Cushion. Its successful automatic provider refresh window is six hours; Worker KV is the cross-isolate reuse layer when configured. The bundled Yahoo quoteSummary response also contains valuation, financial-health, earnings-date and price fields, so it is cached as one response rather than creating additional provider calls solely to assign different field TTLs. Its price fields are supplemental research only and never replace the separate live quote pipeline.

Company news uses a 15-minute successful-result cache and Stocktwits uses five minutes. Provider fetch timestamps are preserved when Worker cache metadata is available. Completed daily/weekly/monthly historical windows may be shared for 24 hours; current/incomplete windows and intraday history remain on a five-minute cache. Exchange calendar holidays use 24 hours, market events three hours, and current market status retains its 15-second policy. Complete date-scoped historical FX remains eligible for 24-hour reuse; partial and unavailable FX results retain their short retry windows.

A stale Yahoo research result may be returned for up to 18 hours after its six-hour fresh window when the provider is unavailable. It carries the original provider fetch timestamp and an explicit stale marker. The browser retains that value but retries local revalidation after five minutes; it does not relabel the stale response as a fresh six-hour success. Manual refresh can request revalidation, but Worker cache freshness still prevents an upstream provider call during the valid six-hour window.

The Worker KV cache stores only public market research with versioned, hashed keys. It must never store broker/account records, user identifiers, API credentials, session tokens or in-flight Promises. KV is eventually consistent and does not provide a global lock, so concurrent cold-cache misses across isolates may still create duplicate provider calls. See [the complete resource policy](market-data-refresh-policy.md).

## Financial and security boundaries

The portfolio snapshot remains atomic for financially coupled state: positions, tranches, cash/debt, and transaction-journal changes are not split into independently mergeable fragments. Closed History/cashflows remain a separately revisioned record with their existing deterministic reconciliation owner. Guest projections remain server-filtered, account-scoped, and read-only. Broker records remain read-only evidence; the coordinator does not create app-owned financial postings.

Missing, malformed, stale, or unavailable data is never converted to zero or an empty snapshot. Last-known-good data remains visible as stale/unavailable and failed requests do not appear successful.

The read-only `/api/auth/startup-bundle` endpoint is the only new Worker route. It returns the existing encrypted administrator state envelope/revision or the existing account-scoped guest projection; it introduces no encryption format, persisted portfolio schema, or independently writable financial fragment. Existing `/api/auth/me`, `/api/auth/cloud-key`, `/api/state`, `/api/guest-portfolio`, `/api/history`, and broker interfaces retain their authorization, encryption, revision/ETag, idempotency, recovery, and last-known-good contracts.

## Validation

`src/services/pageDataLoadingCoordinator.test.ts` covers page/role/section mapping, coalescing, independent freshness, failure retry, visibility revalidation, session-generation isolation, and guest projection-before-quotes ordering. `src/services/portfolioAutoRefresh.test.ts` verifies scheduled/visibility use the active-page path while explicit Manual Sync remains comprehensive. `src/components/ClosedHistoryDesk.test.ts` verifies hidden Trades subscriptions pause.

The exact-head GitHub Actions merge gate and Operations Browser Journey remain required. Mocked CI is not production multi-device or live-broker proof.
