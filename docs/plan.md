# Portfolio Terminal Audit Plan

## Audit conclusion

The app is a robust modular monolith with a strong deterministic financial core and unusually broad automated coverage. The highest-risk work is not a visual rewrite or framework migration. It is completing the integrity, authorization, security, observability and release gates already identified in the repository, while reducing a small number of high-risk hotspots that make future changes less reliable.

Baseline verification in this audit:
- TypeScript typecheck passed.
- Oxlint passed.
- All 241 test files passed, with 3,172 tests passing.
- Production build passed.
- Source complexity audit found 22 source files over 750 lines and substantial repeated CSS structure.
- Knip completed without reported findings.
- The reconciliation UI chunk is close to its 500 KB raw / 150 KB gzip budget (484.8 KB / 131.5 KB gzip).

## Priority 1 - complete browser and release security

Implement and verify an actual production response-header CSP rather than relying on the current partial meta policy.

Scope:
- Reconfirm the live static-host and deployment constraints.
- Inventory every script, style, font, image, media, worker, WebSocket and connect sink in the built artifact.
- Introduce a GitHub Pages-compatible header mechanism or approve a hosting change.
- Roll out CSP report-only first, review violations, then enforce the narrowest viable policy.
- Restore `frame-ancestors 'none'` and tighten `style-src` from `unsafe-inline` through hashes, scoped inline styles or a nonce-compatible mechanism.
- Add browser and source-level checks for credentials in URLs, DOM, console output and diagnostics.
- Complete account-switch, logout, password-change and session-revocation browser isolation checks.
- Verify live GitHub rulesets and `cloudflare-production` environment protections; do not claim PT-17 release gates complete until repository settings are independently rechecked.

Acceptance criteria:
- The production artifact passes auth, sync, market, settings, PWA, worker, guest and external-link journeys under a stricter enforced CSP.
- No broad wildcard CSP source expressions or `unsafe-eval`.
- `frame-ancestors`, `base-uri`, `object-src`, script, style and connect directives are enforced by a response header in production.
- Exact SHA and post-deployment evidence are retained.

## Priority 2 - finish auditable mutation and broker reconciliation contracts

Before expanding performance analytics or projections, close the remaining transaction and reconciliation gaps documented by PT-02/PT-04.

Scope:
- Inventory every portfolio mutation path, including deposits, withdrawals, dividends, fees, transfers, corporate actions and imported executions.
- Make the mutation event contract and replay coverage exhaustive for supported operations.
- Strengthen idempotency across local retries, cross-tab behavior and Worker revision conflicts.
- Extend reconciliation from aggregate quantities to execution/cashflow/fee/price/timestamp evidence.
- Preserve broker facts and app-owned cost basis separately; no silent broker writeback.
- Define a reviewed resolution workflow with event/journal linkage and rollback-safe compatibility.
- Complete backup/restore, interrupted replay and unsupported-history failure behavior.

Acceptance criteria:
- Supported mutations have replay and lot-parity tests.
- Broker discrepancies are deterministic, explainable and matched with source timestamps/provenance.
- Corrections require an explicit reviewed command and remain journal/audit linked.
- Unsupported or ambiguous histories remain visible and fail closed rather than being reconstructed.
- Existing 3,172-test baseline remains green.

## Priority 3 - reduce high-risk architectural hotspots

Refactor the largest or most control-heavy modules only where they are a demonstrated maintenance or reliability risk. Do not change canonical financial semantics or schema.

Primary targets:
- `src/store/portfolioStore.ts` - split mutation, replay, revision/conflict and accounting invariants.
- `app.ts` - divide startup, sync, broker, auth and history orchestration into already-similar runtime services.
- `worker.js` and `state-store.js` - separate route dispatch, authorization, validation, revision and encryption lifecycle boundaries.
- `src/services/storage.ts` - split persistence codec, migration, backup and browser-storage policies.
- `src/domain/brokerTransactionReconciliation.ts` - extract evidence matching stages and explicit result types.
- The 484 KB reconciliation UI area - split its search, review, execution matching and presentation layers while preserving lazy loading and the bundle budget.

Supporting targets:
- Consolidate repeated CSS patterns into a documented stylesheet architecture; preserve the existing component and responsive contracts.
- Remove source duplication and repeated copy where English/Russian localization is drifting.
- Replace giant component functions such as `App`, `SettingsDesk`, `CashCushionDesk`, `MarketInsightsPanel` and `SummaryMetricsGrid` only with focused extracted hooks/components, not broad rewrites.

Acceptance criteria:
- Each refactor preserves public contracts and builds one small independent behavior slice at a time.
- Add or update focused tests around the extracted boundary.
- Complexity hotspots move down without changing output, financial formulas or persisted data.
- No lifecycle, auth or session behavior changes as incidental side effects.

## Priority 4 - turn approved portfolio and performance foundations into integrated product workflows

Only after PT-02/PT-16/PT-05 prerequisites are accepted, continue from the implemented deterministic kernels.

Scope:
- Integrate sourced valuation and transaction flows into the performance dashboard.
- Add time-weighted/money-weighted period views, contribution and benchmark comparisons only from comparable currency and provenance inputs.
- Integrate configurable risk budgets and alerts with the existing margin/risk engine.
- Complete market-history/corporate-action provenance before adding projections.
- Implement independent tenant ownership only after authorization, KMS key custody, migration, rollback and adversarial authorization tests are approved.
- Keep current shared-admin/guest behavior unchanged during this work.

Acceptance criteria:
- Missing or mixed-currency inputs remain unknown.
- Performance and risk numbers are reproducible and linked to methodology/source data.
- Tenant financial writes are disabled until all approval gates are recorded.

## Priority 5 - UX, accessibility and reliability refinements

Apply refinements after financial/security correctness and with focused browser evidence.

Recommended changes:
- Finish an application-wide keyboard/focus and dialog lifecycle audit; retain modal focus return and escape behavior.
- Add stronger loading, stale-data and partial-failure states for broker/market sync so last-known-good values cannot look current.
- Standardize empty states and action hierarchy across combined positions, balance, history and settings desks.
- Improve table density and overflow behavior on small screens while preserving readable numeric alignment.
- Use consistent date, currency, quantity and negative-value formatting in every localized surface.
- Continue stale quote/provider freshness improvements and show source/receipt timing consistently.
- Add recovery guidance to cloud revision conflicts, backup restore failures and PWA update failures.
- Split the largest reconciliation UI chunk further if future growth causes it to approach the hard budget.

Acceptance criteria:
- Key journeys pass desktop/mobile browser checks in English and Russian.
- Partial data and unavailable providers remain visibly distinct from loaded values.
- Focus, navigation, close behavior and keyboard commands remain consistent.
- Added copy is localized and PWA/offline behavior remains intact.

## Priority 6 - release and observability maturity

Complete the remaining PT-17 gate with privacy-approved instrumentation.

Scope:
- Add a documented and redacted operational event contract for sync, provider, reconciliation and recovery outcomes.
- Do not emit account, ticker, quantity, price, P&L, credential or prompt fields.
- Establish release SLOs only after repeated comparable browser and authenticated live-broker samples.
- Preserve exact-SHA CI, worker deployment and Pages artifact evidence for every release.
- Improve change-aware CI review so a skipped browser/job is visibly distinguished from a passed one.
- Keep manual live-broker and Market Depth evidence separate from mocked browser fixtures.

Acceptance criteria:
- Privacy approval precedes any production telemetry sink.
- Production observability exposes coarse reliability categories only.
- Browser baselines are compared on the same runner/browser/profile and include environment metadata.
- Every release records merge SHA, CI/security outcomes, deployment SHA, skipped checks and manual evidence.

## Explicitly deferred

Do not implement in the next implementation pass:
- Independent tenant-financial writes or independent investor portfolios.
- Whole-portfolio future projections or alerts before transaction/performance/market provenance completion.
- Broker order placement or autonomous mutations.
- Silent reconstruction of unsupported journal/lot histories.
- Silent use of stale or incomplete broker observations as present facts.
- A framework rewrite or microservice split.
- Activation or product rollout of independent tenant financial writes before PT-02/PT-05 authorization, KMS, migration, recovery and adversarial-isolation gates are independently accepted. The hardened tenant storage boundary may be deployed while `financialDataEnabled` remains false.

## Execution checkpoint — 2026-12-06

This checkpoint records a narrow PT-16/PT-17 implementation slice delivered to `dev` through [PR #874](https://github.com/armave/portfolio-terminal/pull/874) and selectively prepared for production. It does not close the broader browser-security or repository-administration gates above.

- Added a regression in `src/components/BrowserSecuritySurface.test.ts` that enumerates JSX anchors across production component files and fails when a new anchor is introduced outside the reviewed set. The five currently reviewed link-bearing components and their destination policies are recorded in [the browser security review](pt16-browser-security-review.md).
- Rechecked the live repository Rulesets API. The active `main-protection` ruleset has no required-status-check rule, requires zero approving reviews and has a `RepositoryRole` always-bypass actor; no repository-level `dev` ruleset is visible. Detailed classic/organization protection and `cloudflare-production` environment controls remain unverified. See [the settings follow-up](ci/github-settings-follow-up.md).
- The exact source candidate `a81f9a20d36a6f82d515411b562132fde3fb0057` passed [Pull Request CI #47569600054](https://github.com/armave/portfolio-terminal/actions/runs/47569600054) and [Security & Workflow Validation #47569600136](https://github.com/armave/portfolio-terminal/actions/runs/47569600136) before the dev merge. Typecheck, lint, full Vitest/Worker/V8 coverage, dependency audits, dead-code validation, production build, PWA/production browser smoke, desktop/mobile performance, Operations Browser Journey, coverage floors, secret scan and CodeQL passed. Pages deployment jobs were skipped on the dev PR, as expected.
- This change does not enable response-header CSP, production telemetry, tenant financial writes, KMS provisioning, broker writeback, manual cash posting or any accounting/formula/persisted-data change. These remain governed by the gates above. No Worker deployment is part of this slice.
## Execution checkpoint — 2026-12-06 (TradeNet fee reversal)

- Review found a signed-direction inconsistency in the shared cashflow normalization path: TradeNet `agent_fee_reverted` and `agent_fee_annual_reverted` are classified as commissions, but the existing expense normalizer previously recognized refund/rebate/reimbursement wording only. Explicit provider reversal labels could therefore be interpreted as negative charges.
- PR [#878](https://github.com/armave/portfolio-terminal/pull/878) corrected the shared normalizer and added regression coverage for both provider codes, including the existing `normalizeCashflow` reconciliation boundary and a negative control confirming ordinary agent-fee rows remain negative. It merged into `dev` at `3817963e32356380887d6022296f1f1d9d8af00a`.
- Exact-head PR validation passed on `87e207e973d0139604d225af88317226d6eab0af`: [Pull Request CI #47671140368](https://github.com/armave/portfolio-terminal/actions/runs/47671140368) and [Security & Workflow Validation #47671140313](https://github.com/armave/portfolio-terminal/actions/runs/47671140313). Post-merge `dev` validation also passed on `3817963e32356380887d6022296f1f1d9d8af00a`: [Pull Request CI #47671686827](https://github.com/armave/portfolio-terminal/actions/runs/47671686827) and [Security & Workflow Validation #47671686857](https://github.com/armave/portfolio-terminal/actions/runs/47671686857).
- The production promotion is deliberately a narrow patch on the current `main` architecture, not a merge of divergent `dev` history. It changes the shared classifier/normalizer, the two existing regression-test files, and the Cash Activity/audit references only. The main-target production promotion is tracked in [PR #879](https://github.com/armave/portfolio-terminal/pull/879), based on the current `main` head and containing only this six-file change.
- Cash Activity remains read-only/evidence-only. No cash or margin-debt posting, canonical state mutation, accounting formula, FIFO, fee-allocation, persistence schema, Worker, Durable Object, or tenant activation behavior changes. No Worker deployment is required.
