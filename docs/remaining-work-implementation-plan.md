# Remaining work and promotion gate register

**Status updated:** 2026-12-06  
**Production application baseline (`main`):** `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f`  
**Development baseline reviewed (`dev`):** `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7`  
**Branch relationship at this baseline:** `main` and `dev` have diverged by four commits each; their merge base is `5180f4c5e634f27cb96d89f11dfe768c3429d33e`. Preserve this ancestry; do not bulk-merge one branch into the other as part of a client PR. No open issues or PRs were returned immediately before this audit PR was created.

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

**Promotion boundary:** the tenant storage scaffold is deployed to production and present on `dev`, but its financial-data route remains disabled by the trusted directory flag. Do not turn on `financialDataEnabled` as part of this PR. The current `main`/`dev` divergence is four commits each; preserve it and use a focused PR.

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

- **Production main and development are intentionally diverged.** The latest inspected heads are `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f` (`main`) and `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7` (`dev`); comparison reports four commits ahead and four behind with merge base `5180f4c5e634f27cb96d89f11dfe768c3429d33e`.
- The tenant storage scaffold is present on `main`; the route remains hard-disabled. Production deployment of the scaffold must not be described as activation of independent editable portfolios.
- PR [#876](https://github.com/armave/portfolio-terminal/pull/876) has merged to `dev` and PR [#877](https://github.com/armave/portfolio-terminal/pull/877) promoted the equivalent client feature to `main`. No other open PRs or issues were returned immediately before this audit PR was opened. Several historical tracker URLs (including #539, #547 and #561) return GitHub `410 Gone`; do not present these as active tickets. Recreate scoped replacement issues only when the owner approves the next implementation/administrative work.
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

- **Latest main client release:** `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f`; [Pull Request CI #47631335510](https://github.com/armave/portfolio-terminal/actions/runs/47631335510); [Security & Workflow Validation #47631335507](https://github.com/armave/portfolio-terminal/actions/runs/47631335507). The exact-head run passed application validation, browser journeys, coverage, Pages artifact staging and Pages deployment.
- **Account-deletion backend dependency:** `6f3e68dc177c312c553ccc3873c94f44c39fa650`; [Cloudflare Worker deployment #47520722105](https://github.com/armave/portfolio-terminal/actions/runs/47520722105) succeeded and verified the exact deployed version.
- **Tenant boundary promotion:** commit [`7281b320`](https://github.com/armave/portfolio-terminal/commit/7281b320da2c020043f822019c800cb209ed740d) includes the tenant route/DO/KMS boundary on `main`; the route remains hard-disabled. This proves code deployment, not live AWS KMS configuration, tenant migration/restore readiness or approval to enable financial data.
- **Latest inspected dev push:** `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7`; [Pull Request CI #47630921138](https://github.com/armave/portfolio-terminal/actions/runs/47630921138) and [Security & Workflow Validation #47630921079](https://github.com/armave/portfolio-terminal/actions/runs/47630921079) both succeeded. Pages publication jobs were correctly skipped on the `dev` push.


## Execution checkpoint — 2026-12-06 (post PR #876/#877)

The repository baseline was refreshed before this focused audit change:
- Production `main` is `56d7f3f5a3cef0d63e4a2b912af9509a59fc000f`; development `dev` is `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7`. They have diverged by four commits each from `5180f4c5e634f27cb96d89f11dfe768c3429d33e`; preserve ancestry and submit client/domain/docs work only as a focused PR to `dev`.
- PR [#876](https://github.com/armave/portfolio-terminal/pull/876) merged sourced valuation readiness/quote-quality work into `dev` at `9d7b2523112d4a29b05d1d7bf8d4d498f5914ba7`. Its exact feature head `a8f211af8c907d9ac6372eb57a5b350d3c4ba7f8` passed [Pull Request CI #47630669493](https://github.com/armave/portfolio-terminal/actions/runs/47630669493) and [Security & Workflow Validation #47630669489](https://github.com/armave/portfolio-terminal/actions/runs/47630669489). PR [#877](https://github.com/armave/portfolio-terminal/pull/877) promoted the feature to production `main`.
- The latest inspected `dev` push at `9d7b252` passed [Pull Request CI #47630921138](https://github.com/armave/portfolio-terminal/actions/runs/47630921138) and [Security & Workflow Validation #47630921079](https://github.com/armave/portfolio-terminal/actions/runs/47630921079). Application/static checks, full unit tests/coverage, production build, browser smoke/performance and Operations Browser Journey succeeded; Pages staging/deployment jobs were skipped for this `dev` push.
- The latest inspected production `main` push at `56d7f3f` passed [Pull Request CI #47631335510](https://github.com/armave/portfolio-terminal/actions/runs/47631335510) and [Security & Workflow Validation #47631335507](https://github.com/armave/portfolio-terminal/actions/runs/47631335507), including exact Pages artifact staging and deployment.
- The risk domain remains a deterministic, pure calculation engine, not a production integration. Its source-qualified position/capital/history requirements cannot safely be populated from the current valuation fallback contract: the valuation boundary does not supply currency or market-observation provenance for every holding, and finite numeric compatibility fallbacks are explicitly guarded by availability/reliability flags. PT-08 also defers risk budgets pending policy semantics and owner permissions, while PT-13 owns role-aware dashboard integration. Do not bridge this gap with inferred currencies, invented observation times, or planning defaults presented as risk budgets.
- Release-control configuration remains an administrator gate. The maintained [GitHub settings follow-up](ci/github-settings-follow-up.md) records the 2026-12-06 inspection: the visible `main-protection` ruleset had no required status checks, required zero approvals, and had an always-bypass `RepositoryRole` actor; no repository-level `dev` ruleset was visible. Classic/organization rules and `cloudflare-production` environment reviewer/branch restrictions remain unverified. The connector could not read the administrative endpoints required to refresh all settings. No repository settings were changed.
- Tenant ownership/KMS/migration/recovery, privacy-approved telemetry and data retention, and response-header CSP/hosting strategy remain gated on owner/security/privacy/hosting decisions. The tenant financial-data path remains disabled. No secret, credential, key, Worker/DO, or production financial-state changes are part of this client audit.
- This audit identified a signed-direction inconsistency for explicit TradeNet agent-fee reversal codes `agent_fee_reverted` and `agent_fee_annual_reverted`. The focused correction treats them as positive commission reversal evidence while ordinary agent-fee charges remain negative. Cash Activity remains read-only and no cash posting or balance mutation is introduced.

**Current handoff:** the cashflow reversal correction and associated documentation are implemented on a feature branch from the current `dev` baseline. Exact-head CI for the resulting PR remains the final validation gate; no local command/test/build or live-broker acceptance is claimed.
