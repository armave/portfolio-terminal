# Portfolio Navigator audit and prioritized improvement plan

- **Reviewed:** 2026-12-06
- **Code baseline:** `dev` at `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7`
- **Review type:** Code-informed product, architecture, security, and delivery audit. This is not a penetration test or production configuration audit.

## Executive assessment

The app has a strong deterministic financial foundation, broad unit coverage, explicit stale/incomplete-data behavior, and a useful modular-monolith architecture. The highest-value next work is to close the remaining browser-security and release-control gates, keep the future tenant data plane safely disabled until its prerequisites are proven, and continue targeted domain integrations without weakening established accounting contracts.

I would **not** start with a framework rewrite, microservice split, wholesale UI redesign, journal cutover, or new financial behavior. The most useful refactoring is incremental work at boundaries already under change, with financial and authorization parity tests.

## Audit basis and limits

- Reviewed the current checkout, `index.html`, project architecture/security/reliability references, and the [remaining work and promotion gate register](remaining-work-implementation-plan.md), whose status was refreshed on 2026-12-06.
- Ran `npm run audit:complexity`. Its lexical heuristic scanned 245 source files / 74,073 lines and flagged 22 files over 750 lines, 211 functions over its complexity threshold, and 163 repeated CSS selector groups. These counts identify review candidates; they do not prove defects or justify splitting a file by size alone.
- The checkout is `dev`; the register distinguishes its state from production `main`. Owner-confirmed manual acceptance is not independently reproduced evidence. Live repository settings, production hosting headers, and authenticated production behavior were not verified in this review.
- Repository source and history were reviewed through the GitHub repository interface; no local clone or terminal execution was available in this audit. At the current checkpoint, `dev` `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7` passes [Pull Request CI #47630921138](https://github.com/armave/portfolio-terminal/actions/runs/47630921138) and [Security & Workflow Validation #47630921079](https://github.com/armave/portfolio-terminal/actions/runs/47630921079). Production `main` `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f` passes [Pull Request CI #47631335510](https://github.com/armave/portfolio-terminal/actions/runs/47631335510) and [Security & Workflow Validation #47631335507](https://github.com/armave/portfolio-terminal/actions/runs/47631335507), including exact GitHub Pages artifact staging and deployment. This audit does not claim a local test execution, penetration test, live broker test, or production security certification.

## Ranked priorities

### 1. Complete browser security and data-lifecycle decisions

**Why it matters:** Portfolio information and credentials are available to the browser application. The current CSP in `index.html` is an interim meta policy, not a complete response-header policy; it permits inline styles, and meta CSP cannot enforce `frame-ancestors`. The product decision is to retain GitHub Pages, which does not expose repository-level custom response headers for this site. The broader URL/HTML sink, account-switch, provider-key, backup, and AI-data lifecycle reviews remain incomplete.

**Hosting decision (2026-12-15):** Keep GitHub Pages. A hosting migration or proxy/CDN in front of Pages is not authorized by this decision. Continue the narrow, measured meta CSP and source-level sink controls; keep response-header-only protections explicitly unresolved. This is not a security risk acceptance or closure of PT-16.

**Implement / decide:**

1. Preserve the current GitHub Pages deployment path and the supported in-document CSP. Do not claim report-only CSP, `frame-ancestors`, or other response-header controls from the meta policy. The meta policy now also denies page-initiated frame loads with `frame-src 'none'`; this does not prevent other sites from framing the app.
2. Keep the production-artifact script, style, image, font, connect, worker, frame, media, navigation, and external-link sink inventory current. Extend the meta policy only for measured, supported directives; keep `unsafe-eval` and broad wildcard sources out.
3. Complete hostile-content and credential-exposure checks for imported/provider content, links, DOM, URLs, logs, logout, session revocation, and account switching.
4. Record data-owner/privacy decisions for backups and exports, account/workspace deletion, external copies, Gemini prompt/provider handling, and diagnostic retention. Keep any new telemetry sink disabled until purpose, fields, access, retention, and deletion are approved.

**Acceptance:** Production browser journeys pass under the supported meta policy; source and browser tests cover the reviewed sinks and account lifecycle; unsupported response-header protections remain explicitly recorded as unresolved; data-retention claims match implemented behavior and approved policy.

**Gate:** The GitHub Pages hosting decision is settled; response-header-only protections remain a documented platform limitation. Security and data-owner/privacy decisions are still required. See the [browser security review](pt16-browser-security-review.md), [security threat model](security-threat-model-pt-16.md), and [data-lifecycle inventory](pt16-data-lifecycle-inventory.md).

### 2. Verify release protections and make evidence reproducible

**Why it matters:** The current release workflows provide exact-commit CI, security checks, artifact provenance, and deployment verification. However, the last documented repository-ruleset snapshot did not show required checks on the visible `main` ruleset, and effective organization/classic settings plus the `cloudflare-production` environment protections were not verified. Workflow success alone cannot establish that bypasses and deployment approvals are configured correctly.

**Implement / decide:**

1. Have a repository administrator verify current effective branch rules, required checks, review/bypass policy, and Cloudflare production environment reviewers/branch restrictions.
2. Record the observed configuration and close the gate only with evidence. Recheck after relevant repository or organization policy changes.
3. Continue recording the exact candidate SHA, workflow outcomes, skipped checks, Pages artifact/deployment result, Worker health SHA where applicable, and separate manual/live evidence. Keep client changes on the documented PR path and Worker-only changes on the direct-to-`main` deployment path.
4. Preserve explicit privacy review before exporting operational diagnostics or setting production SLOs.

**Acceptance:** Required checks and environment protections are confirmed against live settings; release records identify the exact tested and deployed revisions and distinguish passed, skipped, mocked, owner-confirmed, and independently verified evidence.

**Gate:** Repository and Cloudflare administrators must verify settings that cannot be established from source alone. See [reliability and release gates](reliability-release-gates.md) and [repository settings follow-up](ci/github-settings-follow-up.md).

### 3. Keep independent tenant financial data disabled until every activation gate passes

**Why it matters:** The present active product model remains one shared administrator workspace plus server-filtered, read-only guest projections. The production Worker now includes a separate tenant-state route and Durable Object boundary promoted in commit `7281b320da2c020043f822019c800cb209ed740d`. The route is hard-disabled while the identity directory reports `financialDataEnabled: false`; deployment of the storage scaffold does not mean independent portfolios are available.

**Implement only if the product is ready to pursue independent portfolios:**

1. Approve ownership, membership, grants, revocation, and server-side authorization semantics for every read, write, export, and stream.
2. Verify live KMS/identity configuration and tenant-bound encryption, rotation, recovery, revocation, and deletion in the actual production environment. The code includes KMS-backed record helpers and signed, replay-resistant Worker-to-DO assertions; this source fact alone is not evidence that AWS credentials, IAM Roles Anywhere, KMS key policy, or operational recovery have been verified live.
3. Prove adversarial cross-tenant authorization tests, dry-run ownership mapping, snapshot/journal/history parity, interrupted migration recovery, and rollback.
4. Obtain security, privacy, and data-owner approval before any production data path or migration is enabled.

**Acceptance:** All ownership, authorization, KMS, recovery, parity, migration, and rollback evidence is accepted before enabling tenant financial writes. Until then, retain `financialDataEnabled: false` and the existing shared-admin/guest behavior.

**Gate:** This is a staged product/security capability, not a routine refactor. See [multi-portfolio tenancy architecture](multi-portfolio-tenancy-architecture.md) and the [promotion gate register](remaining-work-implementation-plan.md).

### 4. Preserve financial trust; finish only evidence-backed integration gaps

**Why it matters:** Financial state and broker facts have different ownership. Changing formulas, treating broker cashflows as postings, or reconstructing unsupported history could silently alter balances or cost basis.

**Current baseline to preserve:**

- `PortfolioState.positions` remains canonical; the journal is additive. Do not cut over to journal-derived state.
- Cash Activity and broker reconciliation remain read-only/evidence-only; do not auto-write broker quantities, cashflows, fees, or cost basis into the portfolio.
- PT-02/PT-04 and related recovery/live-broker/performance scenarios have owner-confirmed acceptance in the current register. The artifacts are not independently reproduced in this audit, so retain that distinction rather than reopening accepted work as unfinished.
- PT-06 already integrates persisted sourced valuations and supported external cashflows into performance views. Broader currency/benchmark inputs and authenticated live verification remain follow-up gates.
- PT-07 has effective-dated alias handling and conservative quality behavior. Broader provider health/history/event coverage and authenticated provider verification remain follow-up work.

**Next work:** Fix a reproducible financial discrepancy or provider lifecycle defect at its owning domain/service boundary. Continue only the PT-06/PT-07 follow-up whose input provenance, currency, timestamps, quality, and expected behavior can be validated. Keep missing, stale, partial, unsupported, or mixed-currency inputs unavailable/unknown rather than substituting zero or current prices.

**Acceptance:** Independent known-answer financial fixtures remain green; calculations reconcile to sourced inputs under documented tolerances; data-quality and provenance are visible; no formula, rounding, FIFO, cash/debt, journal, or persisted-schema change ships without a written compatibility decision and regression fixtures.

**Gate:** Any journal/canonical-state migration, broker writeback, or new posting behavior requires separately approved contracts and rollback evidence. See [financial calculation contracts](financial-calculation-contracts.md), [PT-02](wave-3/workstreams/PT-02-transaction-integrity-completion.md), [PT-06](wave-3/workstreams/PT-06-performance-integration.md), and [PT-07](wave-3/workstreams/PT-07-market-data-lifecycle.md).

### 5. Refactor high-risk hotspots incrementally, not by line count

**Why it matters:** The complexity audit flagged large and control-heavy modules, including `state-store.js`, `worker.js`, `src/store/portfolioStore.ts`, `app.ts`, `src/services/storage.ts`, `src/domain/brokerTransactionReconciliation.ts`, `src/domain/portfolioTransactionJournal.ts`, and large presentation components. Concentrated responsibilities raise review and regression risk, especially around auth, persistence, financial mutations, and request orchestration.

**Recommended approach:**

1. Choose a hotspot only when a planned fix or repeated defect exposes a clear responsibility boundary.
2. Extract one cohesive seam at a time: authorization/route policy, storage codec/migration, store mutation/replay, orchestration lifecycle, reconciliation evidence matching, or view/presentation logic.
3. Keep public contracts and persistence behavior stable; add focused parity tests before changing call sites.
4. Prefer existing runtime/domain boundaries over new abstractions. Avoid splitting files into one-function modules without an independently useful contract.
5. Treat repeated CSS selectors and large UI components as cleanup candidates only when the change improves a concrete accessibility, responsiveness, or maintainability problem.

**Acceptance:** Each slice has a narrow responsibility, focused regression coverage, unchanged financial/auth/persistence semantics, and a measurable improvement in reviewability or a reproduced reliability issue. Continue to pass existing bundle budgets.

### 6. Refine accessibility, data-quality feedback, and recovery UX

After the security and financial gates, prioritize fixes demonstrated by browser checks or user reports:

- Verify keyboard navigation, focus entry/return, Escape behavior, and screen-reader labels across dialogs and desk navigation.
- Make stale, unavailable, partial, and last-known-good broker/market observations visually distinct in every relevant workflow.
- Standardize error recovery guidance for sync conflicts, backup import/restore, PWA updates, and provider failures.
- Check dense tables and numeric/date/currency formatting in narrow viewports and both English and Russian.

**Acceptance:** Relevant desktop/mobile journeys pass with keyboard and focus behavior intact; source freshness and failure states remain clear; localization and offline/PWA behavior are preserved. Avoid a broad visual redesign absent measured usability evidence.

### 7. Maintain performance budgets and optimize from comparable measurements

Continue the existing app-entry and lazy reconciliation chunk budgets. Use repeated, comparable browser samples and realistic synthetic portfolio fixtures before changing thresholds or claiming an SLO. Reduce a chunk, request, or render cost only when profiling identifies the bottleneck; do not trade away provenance, error visibility, or lazy loading for an unmeasured optimization.

**Acceptance:** Exact-candidate CI enforces current bundle limits; performance comparisons use the same runner/browser/viewport and documented fixture; regression thresholds are based on enough comparable observations to account for normal variance.

## Explicitly out of scope without separate approval

- Independent tenant financial writes or data migration before the PT-05 gates pass.
- Automatic broker writeback, order placement, manual cash posting, or guessed reconstruction of unsupported history.
- Canonical journal/ledger cutover or financial formula/rounding/FIFO changes without a separate reviewed contract.
- Whole-portfolio projections, alerts, or benchmark/FX displays over incomplete or incomparable inputs.
- Framework rewrite, microservice split, or broad UI rewrite.
- Production telemetry without explicit privacy approval.

## Recommended sequencing

1. Verify live release protections and document the result; in parallel, obtain the hosting/security/privacy decisions for the browser-security work.
2. Close the browser-security and data-lifecycle gaps that have approved owners and an implementable path.
3. Keep the tenant path disabled while completing its authorization/KMS/migration gates only if independent portfolios remain an approved product goal.
4. Preserve accepted PT-02/PT-04 behavior; advance narrowly scoped PT-06/PT-07 follow-up and financial fixes only with evidence.
5. Land incremental refactors and UX/performance refinements alongside those changes, with focused tests and exact-candidate CI.

## Execution checkpoint — 2026-12-06

- Rebased this audit checkpoint on the then-current `dev` head `e47fc8be2275e0c6d5b92770a8d25cf07d6b81d2`. The same review found `main` at `b16fae160c6d1d79a43d8b2e29a710284bafa474`; branches diverged by three commits each, so delivery must remain a focused `dev` PR and preserve that ancestry.
- Reconciled the tenant boundary description: the tenant route/DO and migration are now present on production following commit `7281b320da2c020043f822019c800cb209ed740d`, but `financialDataEnabled` remains false. Do not describe the scaffold as dev-only or independent financial access as enabled.
- The `b35597f` push CI had one five-second timeout in the 12,000-event storage quota test (3,184 of 3,185 tests passed); a later `dev` push at `e47fc8b` completed both Pull Request CI and Security & Workflow Validation successfully. The timeout was not addressed by increasing thresholds or weakening the test.


This checkpoint records the safe repository-side slice completed from the audit plan. It does not close the broader PT-16/PT-17 gates.

- Added a source regression in `BrowserSecuritySurface.test.ts` that inventories JSX anchors across production component files and fails when a new anchor appears outside the reviewed set. The current five link-bearing components and their destination policies are recorded in [the browser security review](pt16-browser-security-review.md).
- Rechecked live repository release settings and recorded the evidence in [the GitHub settings follow-up](ci/github-settings-follow-up.md). The visible `main-protection` ruleset still has no required checks, requires zero approvals and grants an always-bypass role; no repository-level `dev` ruleset is visible. Classic/organization protection details and `cloudflare-production` environment controls remain unverified. A successful CI run is not equivalent to an enforced rule.
- The exact PR-head candidate `aeb66091a7bc5325589b9a841e6b3ba2aef9bbbe` subsequently passed [Pull Request CI #47569371079](https://github.com/armave/portfolio-terminal/actions/runs/47569371079) and [Security & Workflow Validation #47569370966](https://github.com/armave/portfolio-terminal/actions/runs/47569370966). Typecheck, lint, the full Vitest/Worker/V8 suite, dependency audits, dead-code checks, production build, PWA/production browser smoke, desktop/mobile performance sampling, Operations Browser Journey, coverage floors, secret scan and CodeQL passed. Workflow-lint, scheduled/full-history audit and Pages deployment jobs were skipped because their triggers are not applicable to this source-test/docs PR; no Worker deployment was needed.
- No response-header CSP or hosting change, retention/deletion policy, production telemetry, tenant financial-data activation, broker writeback, accounting/formula/persistence change, or speculative performance/refactor work was introduced. Those remain subject to the decisions and evidence listed in the relevant priorities above.

## Execution checkpoint — 2026-12-06 (cashflow reversal audit)

- Current baseline: `dev` `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7`, production `main` `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f`. The branches have diverged by four commits each from merge base `5180f4c5e634f27cb96d89f11dfe768c3429d33e`; keep the client change on a branch from `dev` and do not synchronize or rewrite the divergent ancestry.
- PR [#876](https://github.com/armave/portfolio-terminal/pull/876) delivered sourced valuation readiness and quote-quality visibility to `dev`; PR [#877](https://github.com/armave/portfolio-terminal/pull/877) promoted that client work to production `main`. The previous checkpoint's statement that #876 was open is superseded.
- A concrete cashflow normalization defect was identified: the classifier recognizes TradeNet `agent_fee_reverted` and `agent_fee_annual_reverted` as commissions, but the signed-amount normalizer previously recognized refund/rebate/reimbursement wording only. Since `reverted` was not recognized, an imported commission reversal could receive the same negative sign as an ordinary fee.
- The focused remediation extends the existing shared expense-reversal wording contract, tests both provider codes through `normalizeCashflow`, and retains ordinary agent-fee charges as negative outflows. The row remains broker evidence; no Cash Activity posting, canonical-state mutation, fee-allocation formula, or balance change is introduced.
- Existing Trades refresh/spinner and read-only Cash Activity work were reviewed and are not duplicated. CSP response headers, privacy/data-retention approval, production telemetry, effective repository protections, tenant authorization/KMS/migration and tenant financial-data activation remain external gates.
- Baseline CI evidence is recorded above. The new PR's exact-head checks must be reported independently; no local tests, build, live broker test, Worker deployment, or production Pages deployment are claimed for this source change.

## Related current references

- [Remaining work and promotion gate register](remaining-work-implementation-plan.md)
- [Architecture overview and invariants](architecture.md)
- [Reliability, performance, observability, and release gates](reliability-release-gates.md)
- [Browser security review](pt16-browser-security-review.md)
- [Data lifecycle inventory](pt16-data-lifecycle-inventory.md)
- [Tenant KMS operations](tenant-kms-operations.md)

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
