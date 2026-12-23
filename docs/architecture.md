# Architecture overview and invariants

**Reviewed against:** `main` + `dev`, 2026-12-08  
**Authority:** The implementation and its tests are authoritative. This guide describes the current high-level boundaries; it is not a target-state migration plan.

## Runtime composition

- `src/main.ts` is the browser bootstrap. It mounts the recovery-capable `src/PwaShell.tsx` first and lazily resolves the application runtime through root `app.ts`.
- Root `app.ts` is a compatibility façade that re-exports `src/bootstrap/portfolioApplicationRuntime.ts`; it does not own workflow implementations or a parallel runtime graph.
- `src/bootstrap/portfolioApplicationRuntime.ts` composes infrastructure services and application use cases, creates the typed auth, sync, market-data and navigation controllers, and exposes the `ApplicationRuntime` object.
- `src/PwaShell.tsx` owns app-wide PWA controls and provides `ApplicationRuntime` through `ApplicationRuntimeProvider` before rendering `src/App.tsx`.
- `src/App.tsx` owns the Preact application UI. It consumes runtime capabilities through `useApplicationRuntime()`; it must not import root `app.ts` or the bootstrap composition module directly.
- `src/application/` owns dependency-injected application use cases and cross-service orchestration. UI commands and account/session state flow through typed application controllers; `src/ui/uiEventBus.ts` is limited to transient presentation notifications and UI interaction requests. `history/` owns the administrator Closed History reconciliation operation and its session-scoped coalescing coordinator; `portfolio/` owns the role-specific Manual Sync operation; `backup/` owns the atomic backup-import commit boundary; and `portfolioDataLoadingRuntime.ts` composes the existing page-aware loading and automatic-refresh services. Application modules may depend on domain contracts, canonical stores, types, and infrastructure services, but not on Preact or presentation modules. The former `src/services/` paths for these moved use cases remain compatibility-only re-exports.
- `src/domain/` owns deterministic portfolio calculations, selectors, normalization, calendar logic, and quote-session metadata merging. `src/domain/quoteSessionMetadata.ts` keeps partial-tick daily-move and turnover carry-forward rules independent of store persistence.
- Broker activity reconciliation keeps its public report/facade in `src/domain/brokerTransactionReconciliation.ts`; provider-row and journal-evidence normalization lives in the side-effect-free `src/domain/brokerTransactionReconciliation/normalization.ts` module, with direct unit coverage for that boundary.
- Portfolio performance report assembly remains in `src/domain/portfolioPerformanceIntegration.ts`; transaction, attribution and income/cost adapters live in the side-effect-free `src/domain/portfolioPerformanceIntegration/adapters.ts` module and retain explicit incomplete-data failure paths.
- `src/store/` owns canonical portfolio state and validated state transitions. `src/store/portfolioLiveQuoteMutation.ts` contains the pure live-quote snapshot transformation; `PortfolioStore` retains validation, fast-path gating, persistence ownership, and publication. `src/store/portfolioStateNormalization.ts` contains pure portfolio initialization and snapshot normalization with explicit clock/date, device-view, and transaction-event dependencies; storage reads/writes remain at the `PortfolioStore` boundary. `src/store/portfolioSnapshotIntegrity.ts` isolates import-shape, persisted-valuation, closed-history correction, and transaction-lot parity guards used before snapshot replacement.
- `src/services/` owns infrastructure integrations such as persistence, provider access, and synchronization. `src/services/storage.ts` remains the persistence compatibility façade; `portfolioStorageContext.ts` owns shared browser-storage scope, IndexedDB opening, and snapshot caches; `portfolioRecoveryStorage.ts` owns portfolio recovery and serialized account-scope transitions; `savedHistoryStorage.ts` owns the closed-history sidecar and Freedom baseline/checkpoint markers; and `workspacePreferencesStorage.ts` owns broker, quote-cadence, and disclosure preferences. Device-bound Gateway Secret encryption and recovery remain in `src/services/credentialStorage.ts`, re-exported by the façade.
- `src/features/` contains cohesive feature logic; `src/components/` and `src/ui/` own presentation and UI behavior.
- `src/styles/index.css` is the CSS entry and deterministic module manifest. It imports Tailwind v4 first, declares the `app` layer after Tailwind utilities, then imports the application style modules in preserved source order. `base.css` intentionally remains unlayered for global resets that must override the inlined `startup-critical.css`; other application styles use `layer(app)`. Keep mobile/tablet boundaries non-overlapping at 639/640px and 767/768px.
- The standalone Risk & Stress destination and its unreferenced `src/domain/portfolioRisk.ts` engine have been removed. The active broker-margin risk overview remains in `src/domain/marginRisk.ts` and `src/components/MarginRiskOverviewModal.tsx`.
- `worker.js` is the Cloudflare Worker API boundary. Shared HTTP security/origin and input-validation helpers are in `worker/httpSecurity.js`; TradeNet cashflow pagination and UTC history formatting live in `worker/tradeNetHistory.js`. Tenant-directory schema validation lives in `worker/tenantDirectorySchema.js`, cloud-record chunking and account credential primitives in `worker/cloudRecordChunking.js`, and TradeNet client socket batching plus durable login cooldown state in `worker/freedomSocketBroker.js`. `state-store.js` remains the Portfolio State Durable Object lifecycle and storage owner; its shared Market Depth WebSocket upgrade and sequence-zero snapshot predicate are isolated in `worker/freedomMarketDepthTransport.js`.

## State and responsibility boundaries

1. **Presentation:** render state and emit typed actions or requests. Components should not become alternate owners of financial state or bypass validated store operations.
2. **Application orchestration:** coordinate authentication, lifecycle, provider refresh, command handling, and user confirmation. Keep provider and browser side effects outside deterministic financial calculations.
3. **Portfolio store:** own portfolio mutations, normalization, persistence scheduling, and subscriber publication. Rejected or failed mutations must not publish a partially updated state.
4. **Financial domain:** keep calculations deterministic and independently testable. A formula change requires an explicit contract decision, compatibility analysis, and regression fixtures.
5. **Infrastructure:** isolate browser storage, encryption, cloud revision handling, broker APIs, and market-data providers behind service/Worker boundaries.

`PortfolioState.positions` is the canonical active margin-position collection. The legacy `holdings` shape is a compatibility projection, not an independent source of truth. Preserve that distinction in import, persistence, and UI work.

For non-persisted store notifications, `src/store/portfolioUpdateFastPath.ts` permits a narrow live-quote or display-derived fast path only when all non-volatile and accounting-bearing fields remain unchanged. Quote updates rebuild the legacy `holdings` projection from canonical `positions`; durable writes, persisted updates, and any uncertain candidate continue through full normalization and the existing journal/parity checks. The predicate is deliberately fail-closed for unknown fields.

`src/services/storage.ts` caches each active storage scope's last successful comparable snapshot together with the exact encoded value committed to localStorage. A matching byte-for-byte stored value avoids decoding and serializing the previous snapshot on the next write. An external value change, missing cache, or storage-scope mismatch falls back to normal decoding; failed writes do not advance the cache.

## Financial and asynchronous safety

- Validate imported or provider-supplied data before it can replace accepted portfolio state.
- Keep cost basis separate from current market price. Never manufacture missing cost basis, margin inputs, FX rates, or quote timestamps.
- Carry source, observation time, receipt time, and completeness/freshness metadata where the relevant contract supports them. A recent receipt is not proof of a fresh provider observation.
- Preserve last-known-good values on transient provider failure and expose stale, provisional, incomplete, or unavailable status rather than silently substituting zero.
- Reject stale/out-of-order asynchronous results when a newer request, account transition, or financial mutation makes them obsolete.
- Keep scenario evaluation read-only. AI-generated financial actions remain behind explicit application confirmation.
- Preserve cloud revision checks and surface conflicts; do not silently overwrite another device's newer financial state.

See [financial calculation contracts](financial-calculation-contracts.md) for detailed accounting and valuation semantics.

## Authenticated startup and cloud snapshot readiness

On browser bootstrap, `src/main.ts` starts read-only Gateway Secret restoration and authentication validation alongside the bounded service-worker update discovery. This preparation may populate the existing in-memory authenticated-user cache, but it does not publish the identity, activate an account storage scope, expose workspace data, or mutate portfolio state. If a waiting worker is activated, the page reload discards the prepared result. Otherwise, normal startup consumes it after the PWA decision and then follows the existing identity-publication, account-scoped-storage, and authoritative-snapshot sequence. Invalid-credential cleanup and unauthenticated workspace presentation are also deferred until the prepared result is consumed; transient validation failures retain the existing retry/error behavior.

Startup preparation uses the read-only `GET /api/auth/startup-bundle` route to validate the session once and obtain the role-scoped initial snapshot in the same Durable Object request. Administrators receive the public user, shared cloud encryption key, encrypted owner-state envelope and its revision. Guests receive the public user plus only their own server-filtered guest projection and ledger; the guest payload has no administrator key or owner-state fields. The Worker applies the `/api/auth/me` IP-edge and per-account guest rate-limit policies, marks the response `Cache-Control: no-store`, and strips the internal principal headers used to key the guest limiter. Existing auth/key/state/guest endpoints remain available; a 404/405 uses their legacy request sequence as a client fallback.

The bundle is held in memory under its session token until the matching identity activates and hydrates the correct IndexedDB scope. The existing admin cloud-pull or guest projection hydrator is invoked immediately after that identity boundary, overlapping the remaining synchronous desk setup. Admin state then follows the existing encrypted cloud decryption, schema validation, PortfolioStore commit, revision coordination, migration and conflict path. The shared key is re-primed only after identity activation because account changes clear the previous key cache. Guest snapshots enter the existing guest hydration owner. The shell preconnects to the Worker and starts downloading the dynamic root app module immediately after mount/watchdog, while runtime initialization still waits for first paint and the PWA waiting-worker decision. Target desk chunks are preloaded alongside account storage hydration. Restored admin ticker quotes begin immediately; only symbols added by the accepted remote snapshot receive an extra targeted quote pass, while cloud-write and full workspace-ready gates remain held through complete snapshot/migration settlement.

Administrator startup treats an accepted cloud snapshot and full synchronization completion as separate milestones. The snapshot-ready boundary is reached only after the response is decrypted, schema-validated, committed through the account-scoped portfolio store, and its cloud revision is accepted. On later starts, the startup-only fast path may reuse that same-scope local snapshot after an authenticated metadata-only `HEAD /api/state` confirms the previously accepted ETag is unchanged and a SHA-256 fingerprint of the current local cloud projection matches the saved fingerprint. The Worker and Durable Object permit this body-free revision probe on the exact `/api/state` and `/api/history` routes only; the normal administrator authentication and guest-denial checks still apply. The fingerprint is stored only in the active portfolio storage namespace; missing, malformed, stale, or inaccessible metadata always falls back to the full encrypted GET/decrypt/validate/commit path. Manual pulls and recovery flows never use this shortcut. The one explicit initial quote refresh may begin at the accepted snapshot boundary while optional encryption-format migration/verification finishes. Quote-only updates during this interval do not release queued cloud writes or scheduled broker/history/performance work. Migration writes read the latest canonical `PortfolioStore` state rather than a snapshot captured before quote refresh. Pending writes, scheduled refreshes, and the PWA workspace-sync-settled signal remain gated until the complete pull/migration operation settles. A failed, conflicting, malformed, or stale-session pull never emits snapshot readiness.

## Trades history synchronization ownership

The administrator Closed History pipeline is coordinated by `createTradesHistorySyncRuntime` in `src/application/history/tradesHistorySyncRuntime.ts`, instantiated by root `app.ts`. The same account/session-generation-scoped coordinator is used by the periodic history scheduler, Manual Sync, Trades-page hydration/recalculation requests, and follow-up refreshes after new broker fills. It coalesces overlapping work and queues a stronger provider refresh behind a weaker cache-only Trades pass.

The coordinator delegates to `createAdminClosedHistorySyncOperation` in `src/application/history/adminClosedHistorySyncOperation.ts`. That operation hydrates and merges the separately revisioned cloud-history record with the local history sidecar and canonical portfolio store, fetches a full cashflow baseline or overlapping incremental cashflow window when required, runs the existing deterministic fee-allocation and audit helpers, commits through `PortfolioStore`, persists the portfolio snapshot and local history sidecar, and conditionally pushes the encrypted cloud-history revision. App-level composition injects account/session identity, broker and cloud transports, store, storage, baseline/checkpoint accessors, and diagnostic callbacks; the operation does not import application globals. A failed portfolio snapshot save restores the prior in-memory state only while the captured account session is still current and stops before the cloud-history write. The history sidecar save remains a separately reported cache warning, consistent with its existing recovery contract.

`ClosedHistoryDesk` is a presentation and user-intent surface: it hydrates from the canonical portfolio snapshot, requests the shared operation, displays the returned store state, and does not own a second cashflow fetch, fee-allocation, or cloud-history write path. The explicit broker-history refresh keeps request ownership so unrelated stream/background updates can refresh displayed rows without settling a different foreground refresh. Late work is rejected using the captured account identity and session generation.

The coordinator keeps bounded in-memory operation counts and durations only. It does not send telemetry, store portfolio data, expose account/session keys, or add a new external logging sink. This does not satisfy PT-16 telemetry approval or PT-17 production observability gates.

Page-aware portfolio data loading is composed by `createPortfolioDataLoadingRuntime` in `src/application/portfolioDataLoadingRuntime.ts`. It binds the account/session-aware `pageDataLoadingCoordinator` to the existing `portfolioAutoRefresh` scheduler. Scheduled and visibility refreshes continue to resolve the active page's resource requirements; explicit Manual Sync continues to invoke the comprehensive role-specific refresh operations. Freshness, in-flight coalescing, account-generation rejection, and the initial workspace-ready gate remain owned by the underlying service coordinators.

## Identity and data boundaries

The current product model is a shared administrator owner workspace plus server-filtered guest projections. Guest access is read-only and account-scoped; it is not an independent editable financial tenant. Worker authorization is the server boundary and must not rely only on client navigation or hidden controls.

The future tenant/workspace model is documented separately in [multi-portfolio tenancy architecture](multi-portfolio-tenancy-architecture.md). That design is not evidence that independent tenant storage, per-tenant keys, migration, or rollback are already implemented.


The Worker and `PortfolioStateDO` enforce complementary boundaries. The Worker applies CORS policy, response security headers (with HSTS only over HTTPS), public session verification, role checks, and route-specific rate limits. The Durable Object repeats session and administrator authorization for the shared state, history, and margin-digest records; public perimeter checks are not treated as sufficient authorization. Worker-originated `/internal/*` calls carry a one-use HMAC-SHA256 assertion over method, route, query, body digest, timestamp, and nonce, verified by the Durable Object. The same `TENANT_INTERNAL_AUTH_SECRET` remains the signing key for the existing tenant-state assertion path.

Upstream Gemini and Finnhub credentials are sent in provider-specific headers, not query strings. Provider error payloads and unexpected exception messages are not returned to clients; server diagnostics emit only allowlisted event categories. The Worker limits expensive provider actions separately for administrator and guest sessions. These controls do not change the public request/response shape used by existing application clients. Expired Freedom stream tickets are cleaned incrementally by the Durable Object alarm. Tenant audit entries are not pruned by this maintenance path; their retention/deletion policy remains an owner decision.

## Validation expectations

For code changes affecting these boundaries, use the repository's exact-head validation gates:

```sh
npm run typecheck
npm test
npm run validate:dead-code
npm run build
```

Add or update focused Vitest coverage for the changed lifecycle, persistence, financial, and authorization behavior. `validate:dead-code` runs the pinned Knip analysis and a non-blocking source-complexity report; use the report to prioritize future extraction work, not as permission to delete active ownership boundaries. Keep English/Russian user-facing copy and translation tests aligned when UI behavior changes. Worker/ Durable Object changes use the repository's direct-to-`main` deployment process and must remain backward-compatible with the client rollout.

## Related maintained references

- [Security threat model](security-threat-model-pt-16.md)
- [Reliability and release gates](reliability-release-gates.md)
- [Session-scoped browser storage](session-scoped-browser-storage.md)
- [Account session policy](account-sessions.md)
- [Current audit and improvement plan](plan.md)

## Page-aware initial data loading and synchronization

The browser restores the account-scoped last-known-good workspace, validates the existing authenticated portfolio or guest snapshot, then requests only the resource domains required by the active page. `src/services/pageDataLoadingCoordinator.ts` owns the page/section resource map, in-memory per-session freshness, in-flight coalescing, and navigation/scheduled/visibility demand. `PortfolioStore` remains the canonical portfolio-state owner. Positions, tranches, cash balances/debt and transaction-journal state remain in the financially atomic encrypted portfolio snapshot; Closed History/cashflows and guest projections retain their existing separate record and server-side ownership boundaries.

Scheduled refresh follows the active page: Combined requests portfolio quotes/checkpoint; Balance requests quotes and broker account snapshots; Trades requests broker execution history and its separate history domain; guest Balance/History request only their authenticated guest projection and quotes needed by Balance; Settings requests no background portfolio, broker, or history data. Domain freshness windows are independent. Returning to a visible tab revalidates the active page; navigating between pages reuses fresh accepted data without creating a new cloud portfolio record as a side effect. Portfolio checkpoints are reserved for scheduled/visibility cycles, durable mutations, and explicit Manual Sync. Explicit Settings Manual Sync remains comprehensive. The first quote pass after the accepted cloud snapshot remains quote-only; broker/history/checkpoint work waits until the existing full workspace-ready gate settles.

Existing section owners remain authoritative: Performance history mounts on disclosure open and reads the accepted portfolio snapshot; Market Insights fetches by active tab; Settings account-directory data is requested only while its disclosure is open; broker reconciliation is lazy-loaded when opened; and Cash Activity demands the Trades history domain when activated. A hidden Trades desk remains mounted for presentation continuity but pauses its execution-history subscriptions and automatic history reconciliation until it becomes active again.

This client-side coordinator introduces no Worker endpoint, encryption-format change, or persisted portfolio schema. Existing authenticated `/api/state`, `/api/history`, guest-projection and broker interfaces retain their authorization, encryption, revision/ETag, idempotency, recovery, and last-known-good contracts.
