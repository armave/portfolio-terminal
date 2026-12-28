# Project documentation

This directory contains maintained product and engineering references, current operational policies, and multi-PR workstream contracts. It is not an archive of completed pull-request plans or dated audit snapshots.

## AI agent guidance

- [AI agent instructions](../AGENTS.md) — mandatory repository-wide instructions for AI coding agents, including inspection, financial correctness, data integrity, security, testing, release, and handoff requirements.

## Product and architecture

- [Product vision and delivery roadmap](product-vision-roadmap.md) — product direction, capability map, and delivery dependencies.
- [Portfolio Navigator audit plan](plan.md) — prioritized integrity, security, architecture, product and release work; independent tenant financial writes remain deferred.
- [Architecture overview and invariants](architecture.md) — lazy bootstrap/runtime composition, typed application controllers (auth/session, broker data, cloud/history sync, market data and navigation owners), feature-sliced vertical directories, Tailwind-ordered CSS cascade layers and breakpoint policy, transient UI event-bus scope, state ownership, authenticated snapshot readiness, Worker route boundaries (typed Freedom route contract and its sanitizer, stream dispatcher, separated upstream proxy/session and ticket/upgrade modules, account and market-data modules, shared state/history, and tenant state), versioned v1/v2/v3 Durable Object ownership, and the one-time TradeNet cooldown handoff.
- [Financial calculation contracts](financial-calculation-contracts.md) — observed financial semantics and compatibility constraints. Update this before changing formulas.
- [Multi-portfolio tenancy architecture](multi-portfolio-tenancy-architecture.md) — ownership and isolation design; the tenant snapshot route/storage boundary is KMS-integrated but remains hard-disabled, not an active independent-tenant financial service.

## Accounts, broker integrations, and UI patterns

- [Account sessions](account-sessions.md) — server-enforced session expiry, per-account session cap, and revocation behavior.
- [Portfolio planning settings](portfolio-settings.md) — admin-managed app guardrails, defaults, scope, and validation boundaries.
- [Cash Activity ledger](cash-activity-ledger.md) — read-only broker cashflow review, evidence-only imports, per-row whitelisted source provenance and summary-eligibility explanations, single-pass full-filter summaries, verified native-currency reporting, and reconciliation/performance rules.
- [Balance holdings and purchase-lot UX](balance-holdings-ux.md) — holdings summary semantics, open purchase-lot layout, explicit funding allocation editing, responsive behavior, and accounting boundaries.
- [Role-based portfolio synchronization](ROLE_SYNC_POLICY.md) — role-specific refresh policy and data visibility.
- [Page-aware data loading and synchronization](page-aware-data-loading.md) — page/section resource requirements, role-scoped single-hop startup bundle, desk-chunk preloading, overlapping local hydration and quote startup, revision-verified snapshot handling, and safe legacy-history migration.
- [Market-data refresh policy](market-data-refresh-policy.md) — resource-specific research freshness, shared Yahoo analyst cache, Worker KV cache ownership, stale-if-error provenance, and quote/broker refresh boundaries.
- [Settings information architecture and safety UX](settings-ux.md) — role-aware navigation, synchronization-status semantics, backup/recovery separation, and financial-setting presentation, including local persistence and recovery health visibility.
- [Session-scoped browser storage](session-scoped-browser-storage.md) — local storage namespaces, authenticated workspace transitions, the versioned account-scoped derived-cache sidecar, split portfolio-recovery/closed-history/preferences services, account-scoped IndexedDB recovery/migration, compact snapshot encoding, durable recovery after localStorage write failures, and read-only persistence diagnostics.
- [Progressive Web App](pwa.md) — install metadata, role-aware home-screen shortcuts, safe app-shell caching, offline limitations, reconnect checks and production smoke coverage.
- [Freedom TradeNet market-data integration](FREEDOM_MARKET_DATA.md) — Worker-backed read-only quote, market-status, order, depth, and date-only FX reference paths, including strict snapshot completeness, bounded quiet-stream verification, provider-reported daily movement, source-specific timeout/network/configuration diagnostics, a 30-second upstream/40-second browser deadline budget, and bounded q-snapshot cancellation, required Worker-secret presence checks, same-session partial-tick carry-forward, and historical broker-report privacy safeguards.
- Broker-reported Net Assets history from both the weekday Worker cron and browser gap-fills is stored in `BrokerStreamDO` v3; authenticated startup recalls the durable series before requesting any missing dates, so completed backfill reports are not fetched again on later sessions. See [financial calculation contracts](financial-calculation-contracts.md) and [Freedom TradeNet market data](FREEDOM_MARKET_DATA.md).
- [REST and Socket transport reliability](rest-socket-transport-reliability.md) — Bounded request retries, closed-market quote pause/resume, account-scoped quiet-stream REST verification, provider cooldowns, and upstream stream health.
- [TradeNet login lockout and recovery](tradenet-login-recovery.md) — one canonical broker session, durable lockout cooldowns, ticket preflight, and paused browser retries.
- [U.S. equity market sessions](us-equity-market-sessions.md) — New York-time session phases, the December 6, 2026 23/5 transition, Freedom Broker's distinct Astana-time schedule, overnight read-only Market Depth probing, holiday treatment, and the boundary between intraday status and financial projection dates.
- [TradeNet account risk controls](TRADE_NET_ACCOUNT_CONTROLS_IMPLEMENTATION.md) — read-only account/instrument-constraint specification, including the distinction between app-side scenario estimates and currently unverified broker buying power/quantity caps.
- [Request orchestration](request-orchestration-r03-r05-2026-11-13.md) — shared scheduler priorities, request lifecycle, history synchronization and regression gates.
- [Shared table pagination](table-pagination-pattern.md) — the supported reusable pagination pattern.
- [Shared UI components](shared-ui-components.md) — operation activity feedback, data-quality notices, notification viewport and their ownership contracts.
- [Trades history UX](trades-history-ux.md) — broker freshness, refresh semantics, sorting, and explicit exact/bounded/unknown financial data-quality presentation.
- [Trades history synchronization ownership](trades-history-sync-ownership.md) — account/session-scoped reconciliation, coalescing, request-owned progress, checkpoint safety, and persistence boundaries.
- [Compare Exits UX](exit-comparison-ux.md) — scenario cost breakdown, quote provenance, signed cash/debt interpretation, exact dates, and responsive results presentation.
- [Portfolio Health Center and reconciliation entry](portfolio-health-center-ux.md) — source-specific freshness/status semantics and the direct entry to read-only broker reconciliation.
- [Combined Margin workspace UX](combined-workspace-ux.md) — selected-position KPI hierarchy, cost-basis and allocation safeguards, sticky active section navigation, projections and research disclosures.
- [Workspace navigation and responsive shell](workspace-navigation.md) — role-aware primary destinations, independent ticker selection, phone dock ownership, responsive breakpoints, keyboard behavior, and unchanged PWA shortcut routing.

## Security and release quality

- [Picomatch ReDoS backport](ci/picomatch-redos-backport.md) — temporary, source-attributed v2/v4 backports, dependency resolution, regression evidence and retirement conditions.
- [Tenant KMS operations](tenant-kms-operations.md) — AWS KMS / IAM Roles Anywhere setup, Worker secret configuration, key provisioning and operational gates.
- [PT-16 tenant-key lifecycle ADR](pt16-tenant-key-lifecycle-adr.md) — proposed DEK/KEK ownership, versioned envelopes, unwrap boundary and rotation/recovery state machine.
- [PT-16 data lifecycle inventory](pt16-data-lifecycle-inventory.md) — observed financial-data storage surfaces and proposed retention/export/deletion controls.
- [PT-16 browser security review](pt16-browser-security-review.md) — GitHub Pages CSP boundary, XSS surfaces, credential-exposure tests, and provider error-response redaction boundaries.
- [PT-16 security and data-lifecycle threat model](security-threat-model-pt-16.md) — observed controls and residual risks; not a penetration test.
- [Reliability, performance, observability, and release gates](reliability-release-gates.md) — exact-head automated CI, separate cloud snapshot/full-sync readiness, authenticated synthetic portfolio/Combined dashboard/Trades performance evidence, actionable failure summaries, and browser diagnostic artifacts.
- [CI coverage baseline — 2026-11-17](ci/coverage-baseline-2026-11-17.md) — measured V8 coverage, selected financial/store/Worker modules, and aggregate regression floors.
- [Per-module financial and store coverage policy](ci/module-coverage-policy.md) — exact-run baseline, module-specific minimums, fail-closed artifact validation, and threshold maintenance.
- [GitHub repository settings follow-up](ci/github-settings-follow-up.md) — live branch-ruleset and Cloudflare production-environment settings that cannot be managed through workflow files.

## Delivery workstreams

- [Remaining work and promotion gate register](remaining-work-implementation-plan.md) — current production/development baseline, owner-confirmed PT-02–PT-04/performance acceptance, production-deployed but disabled tenant-storage boundary, and remaining PT-05/PT-16/PT-17 approval gates.
- [Wave 2 delivery record](wave-2/README.md) — completed foundation streams and their integration history.
- [Wave 2 performance methodology](wave-2/performance-methodology.md) — deterministic performance-calculation input, TradeNet broker-authoritative Net Assets valuation, clearly labelled app-derived fallback, and source-consistent return quality contract.
- [Performance data-quality visibility](performance-data-quality-visibility.md) — the meaning and limits of quote-quality counts, valuation-history readiness, and source timestamps.
- [Wave 2.5 transparency slice](wave-2.5/README.md) — investor-facing explanations of existing calculations and data quality.
- [Wave 3 roadmap and implementation model](wave-3/README.md) — current ownership, transaction-trust, and integrated-intelligence workstreams.
- [Combined PT-02/PT-03/PT-04/PT-17 acceptance record](wave-3/combined-acceptance-2026-11-23.md) — owner-confirmed manual acceptance for #685–#689, with the absence of independent artifact links recorded explicitly.
- The [Wave 3 workstreams](wave-3/workstreams/) contain the detailed PT-02, PT-04, PT-05, PT-06, and PT-07 contracts and acceptance gates.

## Documentation maintenance

- Keep implementation claims synchronized with code and tests. The source and exact-head CI results take precedence when a document disagrees.
- Mark proposed, partial, and implemented work distinctly. Do not describe a design or mock-based test as deployed or production-verified behavior.
- Keep durable contracts, operational policies, and active cross-PR workstreams here.
- Track temporary audit findings and completed PR checklists in the relevant issue or pull request. Remove branch-specific plans and completed snapshots after their actionable content has been incorporated into maintained references or issues.
- Add links to this index when introducing a new long-lived document; avoid creating a separate dated audit file for a completed change unless it records a lasting contract or unresolved release gate.
