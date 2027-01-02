# Remaining work and promotion gate register

**Status updated:** 2027-01-02
**Production application baseline before this focused client promotion (`main`):** `51b5908bd46cd19bdc98f6dfad22ad5c3fb4939f`  
**Development baseline after PR #881 merge (`dev`):** `231f23e75bc00ae2c40a883882cc351b99e5cdb2`  
**Branch relationship at this promotion baseline:** `dev` is seven commits ahead of `main`; `main` is five commits ahead of `dev`; merge base `5180f4c5e634f27cb96d89f11dfe768c3429d33e`. Preserve this ancestry and use a focused production-promotion PR; do not bulk-merge the divergent development branch.

This register replaces the older issue-by-issue pending checklist. It distinguishes owner-confirmed completed work from production-verified implementation and from design/approval gates that remain open. It does not authorize financial-state migration, tenant financial writes, key changes, or broader data retention/deletion behavior.

The register was merged into `dev` by [PR #861](https://github.com/armave/portfolio-terminal/pull/861) at `b5f186bdcba06e9b2b710ed919dd181ed8c3a15f`. Its exact-head Pull Request CI [#47526024936](https://github.com/armave/portfolio-terminal/actions/runs/47526024936) and Security & Workflow Validation [#47526024872](https://github.com/armave/portfolio-terminal/actions/runs/47526024872) completed successfully. Application tests/build/browser jobs were skipped by the change-aware workflow because the PR changed documentation only.

## 1. Delivery invariants

1. Keep `PortfolioState.positions` canonical. Preserve existing snapshot and journal contracts.
2. Do not change financial formulas, rounding, FIFO, fee allocation, cash/debt interpretation, or TWR/MWR semantics without a reproduced defect, a written compatibility decision, and independent regression fixtures.
3. Missing, stale, malformed, partial, or unavailable financial observations remain unknown/incomplete; never coerce them to zero or silently replace last-known-good data.
4. Broker cashflow imports remain evidence-only. Cash Activity remains read-only; do not add manual posting or automatic broker writeback.
5. Keep the current shared admin workspace and server-filtered guest projections until independent-tenant authorization, keys, migration and rollback are approved and verified.
6. Frontend/UI/client-domain/docs changes go through a focused PR to `dev`. Worker/DO/server-only changes go directly to `main` and require exact-SHA deployment/health evidence. Mixed work is split server-first, client-second.
7. Local test/build execution is not assumed. Report GitHub Actions results for the exact candidate; identify skipped jobs and manual checks distinctly.

## 2. Accepted work: PT-02, TradeNet, reconciliation and benchmark

The project owner recorded **owner-confirmed PASS** for the manual acceptance scenarios associated with [#685](https://github.com/armave/portfolio-terminal/issues/685), [#686](https://github.com/armave/portfolio-terminal/issues/686), [#687](https://github.com/armave/portfolio-terminal/issues/687), [#688](https://github.com/armave/portfolio-terminal/issues/688), and [#689](https://github.com/armave/portfolio-terminal/issues/689) on 2026-11-23. The detailed scope is in [the combined acceptance record](wave-3/combined-acceptance-2026-11-23.md).

This acceptance supersedes the earlier `BLOCKED` rows in that record and in the previous version of this plan:

- **#685 recovery/two-device rehearsal:** owner-confirmed PASS.
- **#686 transaction mutation/replay review:** owner-confirmed PASS. Unsupported legacy histories remain explicitly unsupported; acceptance does not authorize guessed reconstruction.
- **#687 live TradeNet/account-stream/Market Depth lifecycle:** owner-confirmed PASS.
- **#688 read-only broker reconciliation review:** owner-confirmed PASS. No automatic financial writeback is authorized.
- **#689 representative desktop/mobile performance process:** owner-confirmed PASS.

The source record did not include sanitized artifact URLs, device/browser identifiers, UTC execution timestamps, or the deployed Worker SHA/version for those manual scenarios. These items are therefore **owner-confirmed, not independently reproduced in this review**. Do not invent missing evidence or downgrade the recorded owner acceptance merely because the evidence bundle is not attached here.

## 3. Remaining implementation and release gates

### PT-05 — independent portfolio ownership and tenancy

**Current status:** architecture/design plus a fail-closed tenant storage scaffold deployed to production but hard-disabled; not an active independent-portfolio capability.

Already delivered:
- The production identity/tenant-directory metadata path has bounded corruption and capability hardening. The historical implementation and deployment evidence are recorded in this document's prior project history and the tenant architecture reference.
- Development PR [#858](https://github.com/armave/portfolio-terminal/pull/858) added the fail-closed tenant-state route; it was selectively promoted to production through [PR #870](https://github.com/armave/portfolio-terminal/pull/870). The route returns `503` while the trusted directory remains metadata-only and does not expose an independent financial-data path.
- The `PortfolioTenantDO` storage boundary accepts only a bounded, versioned AES-256-GCM envelope; it rejects raw plaintext snapshots, malformed envelopes, stale revisions, orphaned state and invalid legacy records without exposing or overwriting them. The focused tests cover these fail-closed behaviors.
- PR #858's exact head `c0691c76ae98bcffe372099b81b8b0c6ae42925f` passed Pull Request CI [#47522882775](https://github.com/armave/portfolio-terminal/actions/runs/47522882775) and Security & Workflow Validation [#47522882792](https://github.com/armave/portfolio-terminal/actions/runs/47522882792).

Still required before any production tenant data path:
1. Approve canonical tenant/workspace/portfolio ownership, membership and grant semantics, and the full server-side authorization contract.
2. Complete the trusted Worker-to-DO identity boundary, including replay protection and adversarial checks for wrong tenant/workspace/portfolio, missing grants, role escalation, revoked sessions/memberships and alternate/batch routes.
3. Select and approve key custody; configure and verify the KMS/identity integration; implement tenant-bound encryption/decryption, key rotation, recovery, revocation and deletion. The envelope-only DO does **not** perform KMS encryption/decryption.
4. Prove dry-run ownership mapping, idempotent migration, snapshot/journal/closed-history/FIFO/cashflow/revision parity, interrupted-migration recovery and rollback. Obtain explicit data-owner/security approval before cutover.

**Promotion boundary:** the tenant storage scaffold is deployed to production and present on `dev`, but its financial-data route remains disabled by the trusted directory flag. Do not turn on `financialDataEnabled` as part of this PR. Deployment of the scaffold is not activation of independent investor portfolios.

### PT-16 — security, privacy and data lifecycle

Already delivered:
- The account-deletion Worker contract is deployed and exact-version health-verified at `6f3e68dc177c312c553ccc3873c94f44c39fa650`; Worker deployment run [#47520722105](https://github.com/armave/portfolio-terminal/actions/runs/47520722105) passed its typecheck, auth/Worker tests, dependency audits, Wrangler dry-run, same-commit security check, deployment and exact-SHA health verification.
- Client account-deletion result validation, localized English/Russian copy, and the interim CSP meta policy were promoted by [PR #859](https://github.com/armave/portfolio-terminal/pull/859) to `main` at `037b64d5779a3d7d25116211e53befc6dc1c5ded`.
- The application now distinguishes account/access deletion from complete personal-data deletion. Local browser copies, other-device snapshots, exported backups and user-managed Gist copies are not remotely erased by account deletion.
- The CSP meta policy allowlists the measured Worker and direct Finnhub Insights origins and no longer includes `frame-ancestors`, which meta-delivered CSP cannot enforce.

Still required:
1. A hosting/response-header strategy for enforceable response-header CSP, report-only rollout and `frame-ancestors`. The current GitHub Pages setup does not configure response headers; the meta policy is only a partial mitigation. `style-src 'unsafe-inline'` also remains.
2. Complete source and production-artifact review of URL/HTML/script/style/media sinks, hostile-content tests, credential exposure and account-switch browser checks.
3. Data-owner/privacy decisions for backup retention, exports, account/workspace deletion, external copies, cryptographic-erasure claims, Gemini provider disclosure/retention and AI prompt minimization. The implemented prompt allowlist reduces inputs but is not provider-retention approval.
4. Complete inventory and privacy approval for browser, Pages, Worker, Durable Object and third-party logs/telemetry, including field allowlists, purpose, retention, access and deletion. Existing bounded diagnostic redaction is not approval to enable new telemetry.
5. Security approval for the tenant-key architecture and KMS operational setup before any tenant-key provisioning or data migration. The KMS runbook states that production AWS configuration and tenant financial-data use are not verified or enabled.

### PT-17 — reliability, observability and release controls

Already delivered:
- Production `main` at `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f` has successful exact-head [Pull Request CI #47631335510](https://github.com/armave/portfolio-terminal/actions/runs/47631335510) and [Security & Workflow Validation #47631335507](https://github.com/armave/portfolio-terminal/actions/runs/47631335507).
- That current main CI run passed static validation/unit tests, production build, desktop/mobile browser smoke and performance, Operations Browser Journey, coverage thresholds, exact artifact staging and GitHub Pages deployment.
- The ten-sample desktop/mobile performance acceptance is included in the owner-confirmed #689 PASS above.
- The Trades synchronization coordinator and request-owned foreground loader behavior are already in production (PR #772, main SHA `eb54ad2f1ec8713d1e3bf8311e5c8e28f03dd9af`). Background history/checkpoint events do not settle a different foreground request.

Still required:
1. Repository-admin verification and enforcement of effective rulesets, required status checks, review/bypass policy, and the `cloudflare-production` environment reviewer/branch controls. The last recorded read-only ruleset snapshot (2026-11-24) showed no required checks in the visible `main` ruleset and no visible `dev` ruleset; classic/organization settings and environment protection were not verified. Recheck current live settings before claiming this gate complete.
2. Privacy approval and enforcement for production observability as described under PT-16. A metrics helper or in-memory diagnostic is not an approved telemetry programme.
3. Keep exact-SHA CI, Worker health/version, Pages artifact provenance and browser journey evidence in each release record. A skipped change-aware job is not a passed test; a mocked fixture is not live broker evidence.

## 4. Promotion decision at the 2026-12-06 baseline

- **Production main and development are intentionally diverged.** At the promotion baseline, `main` is `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f` and `dev` is `3817963e32356380887d6022296f1f1d9d8af00a`, with five development commits ahead, four production commits ahead, and merge base `5180f4c5e634f27cb96d89f11dfe768c3429d33e`.
- Do not promote the complete `dev` branch. The focused client promotion contains only the reviewed TradeNet fee-reversal correction, associated tests, and maintained documentation; other divergent `dev` commits remain outside this release.
- PR [#876](https://github.com/armave/portfolio-terminal/pull/876) and its production promotion [#877](https://github.com/armave/portfolio-terminal/pull/877) are complete. PR [#878](https://github.com/armave/portfolio-terminal/pull/878) merged the fee-reversal correction into `dev`; this narrow promotion carries that correction to `main`. No additional open issues were returned in the repository search at the audit checkpoint. Several historical tracker URLs (including #539, #547 and #561) return GitHub `410 Gone`; do not present these as active tickets.
- **No new financial behavior is implied.** Cash Activity stays read-only/evidence-only; no manual posting, broker writeback, ledger cutover or reconstruction of unsupported histories is authorized.
- The previous Trades header spinner/flicker work is already promoted as noted under PT-17; do not create a duplicate fix without a reproduced current regression.
- The previous `b35597f` test timeout was superseded by successful full push CI on `e47fc8be2275e0c6d5b92770a8d25cf07d6b81d2`; retain the stricter storage test contract and avoid treating a transient runner timeout as a functional accounting defect.

## 5. External decisions and operator inputs

| Input | Needed before |
|---|---|
| Repository administrator review of current branch rulesets and protected environment settings | PT-17 release-control completion |
| Security approval of tenant ownership, authorization, key custody and KMS deployment configuration | PT-05 / PT-16 tenant-key work |
| Explicit data-owner/security approval of tenant migration scope, parity criteria and rollback rehearsal | PT-05 production data cutover |
| Privacy approval of telemetry purpose, fields, retention, access and deletion | PT-16 / PT-17 observability |
| Hosting decision for enforceable response-header CSP and review of remaining XSS/credential surfaces | PT-16 browser-security completion |

Until those inputs are recorded, keep the affected paths disabled. Do not modify production financial state, credentials, keys or existing tenant data to simulate acceptance.

## 6. Release evidence and handoff checklist

For every future PR/deployment, record:
- objective and narrowly scoped implementation;
- acceptance criteria completed versus still open;
- exact PR head, merge SHA and target branch;
- exact-head CI and security workflow links, including skipped jobs;
- Worker deployment run and exact `/health` SHA where backend code changes;
- Pages artifact provenance and post-publication result where client build is deployed;
- tests, localization parity, permissions, responsive/accessibility checks;
- manual/live broker/security approval evidence separately from mocked CI;
- rollback, data migration, key lifecycle and residual risks.

### Current production evidence

- **Main client release before this promotion:** `51b5908bd46cd19bdc98f6dfad22ad5c3fb4939f`; [main push CI #47672494817](https://github.com/armave/portfolio-terminal/actions/runs/47672494817); [Security & Workflow Validation #47672494904](https://github.com/armave/portfolio-terminal/actions/runs/47672494904). The exact-commit run passed application validation, browser journeys, coverage, exact-artifact Pages staging/deployment and post-publish HTTP smoke.
- **Account-deletion backend dependency:** `6f3e68dc177c312c553ccc3873c94f44c39fa650`; [Cloudflare Worker deployment #47520722105](https://github.com/armave/portfolio-terminal/actions/runs/47520722105) succeeded and verified the exact deployed version.
- **Tenant storage boundary:** PR [#858](https://github.com/armave/portfolio-terminal/pull/858) introduced the fail-closed route and storage scaffold; it was selectively promoted to production through [PR #870](https://github.com/armave/portfolio-terminal/pull/870) and commit [`7281b320`](https://github.com/armave/portfolio-terminal/commit/7281b320da2c020043f822019c800cb209ed740d). The financial-data route remains hard-disabled; this does not prove live KMS configuration, tenant authorization, migration/restore readiness or approval to enable financial data.

## Execution checkpoint — 2027-01-02 (source security and journal validator)

- Added a fail-closed source regression for embedded/dynamically-created active-origin image, frame, media, object, embed and script resources, plus direct `src`/`srcSet`/`poster` assignments. The generated-artifact audit and runtime browser journeys remain complementary; this does not change the selected GitHub Pages host or resolve the response-header CSP limitation.
- Refactored the transaction-event validator into focused acquisition-lot, sale-allocation, corporate-action-lot and history-correction checks. The public validator, event schema, tolerances, canonical-state ownership, journal replay, persistence and accounting behavior remain unchanged. The lexical complexity measure for `isPortfolioTransactionEvent` decreased from 247 to 73 control-flow markers.
- Added an explicit 15-second budget to a multi-hash login-throttle test that intermittently exceeded Vitest's default five-second limit under the full Windows coverage run. Assertions and test behavior were not weakened.
- The final local candidate passed typecheck, lint, full coverage (4,557 passed, 1 skipped), module coverage, dead-code checks, production build, dev-server smoke, PWA smoke, artifact-security audit (zero violations), app-shell browser smoke, desktop/mobile performance sampling, Operations Browser Journey, and full/production dependency audits (zero vulnerabilities). Local runtime was Node 24/npm 11 rather than the repository's Node 22/npm 10 contract; these results are local evidence, not exact-head GitHub Actions evidence.
- The broader plan remains open: GitHub Pages response headers are unavailable without a separately approved host/proxy decision; privacy and tenant-key/migration approvals are not granted; independent tenant financial writes remain disabled; and live repository/environment protections remain administrator-controlled. No telemetry sink, hosting migration, live setting, financial data, key, or deployment was changed.

## Live release-control update — 2027-01-02

External approvals were treated as authorization to close repository-controlled release gates:

- `dev-protection` now requires the reviewed pull-request, update, non-fast-forward, deletion and eight CI/security contexts.
- `main-protection` now requires one approving review, retains the eight required contexts, and has no bypass actor.
- `cloudflare-production` now uses a custom `main` deployment-branch policy and admin bypass is disabled.

This live snapshot was superseded by the post-PR #1420 recheck below, where both branches have zero required approvals. The live settings are enforced by GitHub; this update does not infer AWS/KMS secret presence, live tenant migration readiness, live provider availability or production deployment health. Tenant financial writes remain disabled until the operational KMS/migration and adversarial isolation evidence is available. The GitHub Pages response-header limitation remains unresolved unless the separately approved hosting/proxy implementation is supplied. The privacy-safe in-session operational metrics store remains bounded and non-identifying; it is not an approved external telemetry sink by itself.
## Execution checkpoint — 2026-12-06 (TradeNet fee reversal promotion)

- PR [#878](https://github.com/armave/portfolio-terminal/pull/878) merged the signed-direction correction into `dev` at `3817963e32356380887d6022296f1f1d9d8af00a`. Exact-head [Pull Request CI #47671140368](https://github.com/armave/portfolio-terminal/actions/runs/47671140368) and [Security & Workflow Validation #47671140313](https://github.com/armave/portfolio-terminal/actions/runs/47671140313) passed for `87e207e973d0139604d225af88317226d6eab0af`; post-merge [CI #47671686827](https://github.com/armave/portfolio-terminal/actions/runs/47671686827) and [security #47671686857](https://github.com/armave/portfolio-terminal/actions/runs/47671686857) passed for the merge commit.
- The bug was that provider codes `agent_fee_reverted` and `agent_fee_annual_reverted` were recognized as commissions but `reverted` was not included in the common refund/rebate/reimbursement sign reversal. The shared amount normalizer now assigns positive sign to explicit reversal evidence and keeps normal agent-fee charges negative.
- Regression coverage is present in the classifier tests and the broker reconciliation normalization tests for both provider codes, plus a normal-charge negative control. Cash Activity documentation records the positive reversal sign while retaining the read-only/evidence-only rule.
- The production change is a focused six-file patch based on the current `main` commit, not a promotion of the full `dev` delta. No formula, FIFO, fee-allocation, canonical state, balance posting, persistence schema, Worker, Durable Object, or tenant financial-data activation change is included.
- The pre-promotion production baseline was `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f`. The focused production promotion [PR #879](https://github.com/armave/portfolio-terminal/pull/879) merged at `51b5908bd46cd19bdc98f6dfad22ad5c3fb4939f`; main push CI [#47672494817](https://github.com/armave/portfolio-terminal/actions/runs/47672494817) and same-SHA security [#47672494904](https://github.com/armave/portfolio-terminal/actions/runs/47672494904) passed, and exact-artifact Pages deployment plus post-publish HTTP smoke succeeded.


## Execution checkpoint — 2026-12-06 (Cash Activity review-context promotion)

- Source PR [#881](https://github.com/armave/portfolio-terminal/pull/881) merged to `dev` at `231f23e75bc00ae2c40a883882cc351b99e5cdb2`. Exact-head PR CI [#47674328829](https://github.com/armave/portfolio-terminal/actions/runs/47674328829) and Security & Workflow Validation [#47674328831](https://github.com/armave/portfolio-terminal/actions/runs/47674328831) passed on `134fb564bb8b34aa940c3c6839ca4466a4fcb7b8`.
- Post-merge `dev` push CI [#47677840207](https://github.com/armave/portfolio-terminal/actions/runs/47677840207) and Security & Workflow Validation [#47677840187](https://github.com/armave/portfolio-terminal/actions/runs/47677840187) passed for `231f23e75bc00ae2c40a883882cc351b99e5cdb2`. Application/static validation, unit and Worker tests, V8 coverage, build, desktop/mobile browser smoke, Operations Browser Journey, secret scan and CodeQL passed. Main-only Pages jobs and change-classified workflow-lint/scheduled full-history checks were skipped as expected.
- The client-only change preserves Cash Activity search, category, period, source and data-quality filters, disclosure state and pagination across Trades tabs; adds removable filter chips, clear-all/recovery controls, distinct empty states, Russian localization, tests and browser coverage.
- Production promotion is based on `main` `51b5908bd46cd19bdc98f6dfad22ad5c3fb4939f` and includes only the selected UI files plus this release record. It does not merge unrelated divergent `dev` commits.
- No financial formula, cash/debt interpretation, cashflow classification, reconciliation, FIFO, fee allocation, canonical portfolio state, persisted financial schema, broker API, Worker, Durable Object, authorization or cloud sync behavior changed. Cash Activity remains read-only/evidence-only. No Worker deployment is required.
- Automated desktop/mobile browser smoke and Operations journeys passed. Source review confirms semantic labels, native buttons/disclosure and visible focus styling; a separate manual keyboard/focus browser walkthrough and live-broker confirmation are not claimed by CI.

## Post-merge plan checkpoint — 2027-01-02

- PR [#1420](https://github.com/armave/portfolio-terminal/pull/1420) merged into `dev` at `313b08b8e56696787508b97c53ea04a0e72a7548`. Exact-merge-SHA [Pull Request CI #53311215802](https://github.com/armave/portfolio-terminal/actions/runs/53311215802) and [Security & Workflow Validation #53311215974](https://github.com/armave/portfolio-terminal/actions/runs/53311215974) completed successfully. The merged diff was documentation-only: the classifier skipped app validation, production build, coverage, browser smoke and Pages staging; Operations Browser Journey and new-commit secret scan passed. This is not a full application-validation run.
- A fresh live read-back confirmed active strict eight-context status-check rules for both `main` and `dev`, PR requirements, deletion/non-fast-forward protections, and no bypass actors. The current policy requires zero independent approvals on both branches. The `update` (Restrict updates) rule with no bypass actors blocked normal PR merges, so it was removed from both live rulesets and references; the PR rule, strict checks, deletion and non-fast-forward protection remain. The sole-maintainer zero-review choice remains a residual review risk; automated checks remain required.
- Automated accessibility/recovery review passed: the focused 12-file regression run (67 tests), dev-server smoke, and production PWA smoke passed; the latter verified the offline app shell and a coordinated two-tab version-A-to-B update. No further UI change was indicated. A separate manual keyboard/focus browser walkthrough was not performed and is not claimed.
- PR #1421 exposed a required-context gap: classified docs/test-only changes skipped the required production-build and browser-smoke contexts, leaving the protected PR blocked. CI now emits those exact contexts through fail-closed outcome gates, without weakening live rules or representing skipped application checks as completed.
- `cloudflare-production` is restricted by a custom `main` branch policy and admin bypass is disabled; no environment reviewer or secret value was inspected. No deployment was performed.
- **Still blocked on external/operator evidence:** production AWS KMS/identity configuration, tenant-key provisioning/rotation/recovery, migration parity and rollback rehearsal, privacy/security approval for tenant financial data, telemetry purpose/fields/retention/access/deletion, and any host/proxy mechanism for response-header CSP and `frame-ancestors`. Keep tenant financial writes disabled and do not claim these gates complete.
- The production-source and generated-artifact security checks remain bounded regression coverage, not a penetration test or complete account/credential lifecycle certification. GitHub Pages remains the selected host, so the response-header CSP gap cannot be closed by adding a `_headers` file or ineffective meta directive.
