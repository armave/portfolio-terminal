# GitHub repository settings — live configuration and access limits

The GitHub connection used for this work can inspect repository rulesets but does not expose repository-administration writes. The committed workflow files therefore do not claim to have changed these settings.

## Observed repository configuration snapshot — 2026-11-24

Read-only inspection of the repository Rulesets API returned one active repository ruleset (ID `25641648`):

| Setting | Observed value |
|---|---|
| Ruleset | `main-protection` (active) |
| Target | `~DEFAULT_BRANCH` (currently `main`) |
| Rules | Deletion, non-fast-forward, pull-request, and update restrictions |
| Required approving reviews | `0` |
| Code-owner review | Disabled |
| Approval of most recent push | Disabled |
| Review-thread resolution | Not required |
| Required status checks | No required-status-check rule is configured |
| Bypass | A `RepositoryRole` actor (ID `5`) has `always` bypass; confirm the role mapping and intended exception in the live ruleset UI |

No repository ruleset targeting `refs/heads/dev` was returned. This is a repository-level ruleset snapshot, not proof that no organization-level rules or classic branch-protection settings apply. The classic branch-protection endpoint and environment-settings endpoint were not readable through this GitHub connection, so their state remains unverified.

The committed reference files `github-rulesets/main-protection.json` and `github-rulesets/dev-protection.json` already list the intended eight stable CI contexts. Those names were cross-checked against the completed Actions checks on the latest main commit. The live `main-protection` ruleset does not yet contain a required-status-check rule, and there is no active `dev-protection` ruleset visible through the Rulesets API.

**Implication:** successful workflows currently provide evidence but are not enforced by the visible repository ruleset. The existing `main-protection` ruleset also permits a `RepositoryRole` bypass. Do not report #561 as complete until an administrator verifies the effective organization/classic rules, applies the required checks, creates the `dev` ruleset, reviews the bypass policy, and confirms the `cloudflare-production` environment controls.

Repository-content changes can document the observed configuration and provide importable reference payloads, but they cannot change live repository rulesets, classic branch protection, environment reviewers, or deployment permissions. No live repository or environment settings were changed as part of this review.

## Live recheck — 2026-12-06

The repository Rulesets API was re-read on 2026-12-06:

| Setting | Live observation |
|---|---|
| Repository rulesets returned | One: `main-protection` (ID `25641648`), active |
| Ruleset target | `~DEFAULT_BRANCH` (the default branch is `main`) |
| Required status checks | No `required_status_checks` rule is present |
| Required approving reviews | `0` |
| Code-owner review / latest-push approval / review-thread resolution | Disabled |
| Bypass | `RepositoryRole` actor ID `5`, mode `always`; the actor mapping and intended exception require administrator confirmation |
| `dev` branch metadata | `protected: false`; no repository-level `dev` ruleset was returned |
| `main` branch metadata | `protected: true`; the detailed classic branch-protection endpoint returned HTTP 403 to this connection |

The detailed classic branch-protection response could not be read. Organization-level rules, classic protection details, and the `cloudflare-production` environment's reviewers/branch restrictions therefore remain **unverified**. The branch metadata value for `main` is not enough to establish that all intended checks are required.

At the time of this check, `dev` pointed to `ca72bfa1e57e8c0cff4e5330b876387be5c43647` and `main` to `5117f99bd9350d97de259a9dc2b5867a46d57c5e`. The GitHub compare endpoint reported `dev` 2 commits ahead and 2 behind `main`. Preserve this divergence; a client/documentation PR should target `dev` and must not promote or merge the full development branch into production.

The two latest push workflows on the inspected `dev` base commit completed successfully:

- [Pull Request CI #47562786260](https://github.com/armave/portfolio-terminal/actions/runs/47562786260)
- [Security & Workflow Validation #47562786339](https://github.com/armave/portfolio-terminal/actions/runs/47562786339)

These runs validate that exact base commit only. Since the live ruleset does not contain required status checks, their success is evidence of workflow execution, not evidence that GitHub enforces them before merge.

**Administrator action remains required:** inspect the effective organization/classic rules and `cloudflare-production` environment in GitHub Settings; create/activate a `dev` ruleset; add the intended PR checks to both applicable branches; review the zero-review and always-bypass settings; and confirm Cloudflare environment branch restrictions and required reviewers. Do not close this gate based only on repository source or workflow success.

## Branch rulesets

Use **Settings → Rules → Rulesets**.

1. Edit the existing `main-protection` ruleset. Preserve deletion/non-fast-forward/PR rules, but add the required check contexts from `github-rulesets/main-protection.json`, including the **Coverage baseline and thresholds** job.
2. Configure a deliberate, minimal bypass policy. Review the currently observed `RepositoryRole` bypass actor and change it only with administrator approval.
3. Create and activate a `dev-protection` ruleset for `refs/heads/dev` using `github-rulesets/dev-protection.json`.
4. In the UI, select the exact status-check contexts GitHub reports. Depending on the UI, check names can be displayed with a workflow prefix; prefer the live check picker over blindly pasting a differently formatted context.
5. Keep **Financial Integrity Regression** out of required PR checks. It is manual-dispatch-only; automatic PR/push validation runs the full Vitest suite, which already includes its focused financial, persistence, and Worker/authentication tests.
6. Keep scheduled/manual-only audits out of required PR checks. They are not PR validation jobs.

The example JSON files are reference payloads. Review them against the live ruleset schema and current check names before importing.

## Cloudflare production environment

Use **Settings → Environments → cloudflare-production**:

- Restrict deployment branches to `main` only.
- Leave the required reviewers list empty to allow the `main`-only Worker deployment to proceed without a manual approval gate. Keep the environment branch restriction and environment-scoped secrets.
- Store `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as environment secrets (not repository-wide secrets), with the minimum deployment permissions needed.
- Keep the Worker workflow's own `refs/heads/main` guard, Wrangler dry-run, and non-canceling deployment concurrency enabled.

Environment reviewers and branch restrictions are repository settings and cannot be activated by committed YAML alone.

## Live recheck — 2026-12-08

A fresh read-only Rulesets API inspection supersedes the older snapshots above:

| Setting | main-protection (ID 25641648) | dev-protection (ID 29004837) |
|---|---|---|
| Target | refs/heads/main | refs/heads/dev |
| Enforcement | Active | Active |
| Required status checks | Eight configured; strict policy enabled | Empty list; strict policy enabled but no checks are required |
| Pull-request rule | Present | Not present in this ruleset |
| Deletion protection | Present | Present |
| Non-fast-forward protection | Present | Not present in this ruleset |
| Required approving reviews | 0 | Not configured |
| Latest-push / code-owner / thread-resolution review | Disabled | Not configured |
| Bypass actors | RepositoryRole actor ID 5, mode always | None |
| Current connection bypass capability | always | never |

The eight active main status contexts are **Static validation and unit tests**, **Production build and artifact**, **Production browser smoke and performance**, **Operations Browser Journey / Account, Settings and guest browser journey**, **Workflow lint and security analysis**, **New-commit secret scan**, **CodeQL JavaScript and TypeScript**, and **Coverage baseline and thresholds**. This confirms that main's required-check gate is now active. The zero-review requirement and always-bypass actor remain important residual risks and require deliberate administrator review.

The active dev-protection ruleset currently requires no checks and contains no pull-request rule. Thus successful PR/push workflows on dev are CI evidence, but the current live ruleset does not require them before a branch update. Populate the existing dev-protection ruleset with the stable CI contexts in github-rulesets/dev-protection.json, and add the intended PR/update protections.

The environment endpoint for cloudflare-production was not available through this connection. Its branch restriction, required reviewers, and secret scope remain **unverified**; do not infer those controls from the Worker workflow YAML or from a successful deployment.

Exact push validation following diagnostics PR #925:
- [Pull Request CI #6096](https://github.com/armave/portfolio-terminal/actions/runs/48045319880) passed on dev merge commit ac97bcb3fa0d5482e27ff92856e0ddbd9b9e0cbf.
- [Security & Workflow Validation #1895](https://github.com/armave/portfolio-terminal/actions/runs/48045320179) passed on that same commit.

These runs demonstrate that the checks ran on the exact merge commit. They do not make the missing dev required-check configuration effective.

**Administrator actions still required:** populate and activate the dev-protection required-check and pull-request rules; decide whether main requires approval and latest-push approval; review or remove the always-bypass actor only with explicit owner approval; and inspect cloudflare-production branch restrictions/reviewers/secrets in Settings. These are live repository/environment settings and are not changed by the source PR described in this document.

## Live recheck — 2026-12-17

The live repository rulesets API currently reports:

| Setting | `main-protection` (ID 25641648) | `dev-protection` (ID 29004837) |
|---|---|---|
| Enforcement | Active | Active |
| Target | `refs/heads/main` | `refs/heads/dev` |
| Required status checks | Eight automated CI/security contexts | Empty list |
| Required PR approvals | 0 | No PR rule in this ruleset |
| Latest-push / code-owner / thread-resolution approval | Disabled | Not configured |
| Bypass | RepositoryRole actor ID 5, mode `always` | None |
| Connection capability | `always` | `never` |

The active `main-protection` contexts are Static validation and unit tests, Production build and artifact, Production browser smoke and performance, Operations Browser Journey / Account, Settings and guest browser journey, Workflow lint and security analysis, New-commit secret scan, CodeQL JavaScript and TypeScript, and Coverage baseline and thresholds. The live ruleset does not list a standalone **Production release acceptance** status context. The repository CI workflow previously enforced its manual evidence manifest inside the quality job; the code-level dependency is being removed. The checked-in `main-protection.json` reference is aligned to automated checks only.

The current GitHub connection cannot read or modify repository environment settings. The `cloudflare-production` environment's required reviewers, branch restrictions, and secret scope therefore remain **unverified and unchanged** by this repository-code change. The requested target is an empty required-reviewer list, a `main`-only deployment branch restriction, and the existing Cloudflare credentials kept as environment-scoped secrets. Do not infer that the manual deployment approval has been removed until the live environment's reviewer list is checked.

The repository connection also exposes no ruleset-write operation. The observed `dev-protection` ruleset still has no required CI contexts; this was not changed by removal of manual production evidence. The active `main-protection` ruleset's always-bypass actor remains an administrator-controlled exception.

## Live recheck — 2027-01-02

Read-only GitHub REST API inspection confirmed the following effective repository settings:

| Setting | `main-protection` (ID `25641648`) | `dev-protection` (ID `29004837`) |
|---|---|---|
| Enforcement and branch target | Active; `refs/heads/main` | Active; `refs/heads/dev` |
| Required status checks | Eight contexts; strict policy enabled | Empty list; strict policy enabled |
| Pull-request rule | Present; 0 approvals required | Absent |
| Non-fast-forward protection | Present | Absent |
| Bypass | RepositoryRole actor ID 5, mode `always`; current connection can bypass | None; current connection cannot bypass |

The eight required `main` contexts remain Static validation and unit tests, Production build and artifact, Production browser smoke and performance, Operations Browser Journey / Account, Settings and guest browser journey, Workflow lint and security analysis, New-commit secret scan, CodeQL JavaScript and TypeScript, and Coverage baseline and thresholds.

The `cloudflare-production` environment is present, but the environment API reports an empty `protection_rules` list, `deployment_branch_policy: null`, and `can_admins_bypass: true`. The deployment-branch-policies endpoint returned HTTP 404. Treat the absence of environment protection rules and a configured branch restriction as an open production-release control gap; do not infer `main`-only protection from the Worker workflow guard. The environment secret values were not requested or read.

No live ruleset or environment setting was changed. An administrator must decide and configure `dev` PR/update/non-fast-forward rules with required CI checks, deliberately review the `main` always-bypass role, and restrict `cloudflare-production` to `main` with the repository's approved reviewer policy. The read-only findings above supersede the earlier 2026-12-22 snapshot.


## Live recheck — 2026-12-22

The live repository Rulesets API was re-read after the toolchain promotion. The current branch heads at this review are `main` `74d2714b80b4a17b1eb4062c619d8b67320c1dd7` and `dev` `c5b87ce68a908cd85c446ef94236d37d64102564`.

| Setting | `main-protection` (ID `25641648`) | `dev-protection` (ID `29004837`) |
|---|---|---|
| Target | `refs/heads/main` | `refs/heads/dev` |
| Enforcement | Active | Active |
| Required status checks | Eight contexts; strict policy enabled | Rule exists, but required context list is empty |
| Pull-request rule | Present; 0 approvals required | Absent |
| Non-fast-forward protection | Present | Absent |
| Deletion protection | Present | Present |
| Additional update rule | Absent | Absent |
| Bypass actors | `RepositoryRole` actor ID `5`, mode `always` | None |

The live `dev-protection` ruleset currently contains only deletion protection and a strict required-status rule whose `required_status_checks` array is empty. It therefore does not enforce CI before updating `dev`, require PRs, or prohibit non-fast-forward updates. This is a live configuration gap, not merely stale documentation.

The versioned reference at `docs/ci/github-rulesets/dev-protection.json` already specifies the intended active `refs/heads/dev` ruleset: deletion, non-fast-forward, pull-request and update rules, plus the eight strict CI/security contexts listed above. A release-integrity regression test now checks both the main and dev reference payloads against the exact context names. This test guards the repository reference; it does not apply or verify the live ruleset by itself.

**Administrator action required:** in **Settings → Rules → Rulesets**, edit the existing `dev-protection` ruleset (ID `29004837`) and apply the reviewed `docs/ci/github-rulesets/dev-protection.json` settings. Preserve the `refs/heads/dev` target and activate the PR, non-fast-forward, update and eight required-check rules. Re-read the Rulesets API after saving and confirm the contexts, strict policy, and rule types are present. Do not report live dev protection as complete until that read-back succeeds.

The GitHub connection used for this work exposes ruleset reads but no ruleset-write operation, so no live repository ruleset was changed. Classic branch-protection details and the `cloudflare-production` environment settings remain outside the verified surface of this connection. The existing main ruleset's zero-approval rule and always-bypass `RepositoryRole` actor remain unchanged and require explicit administrator review.

## Wrangler CLI pin alignment — 2026-12-22

The production Worker workflow now sets `wranglerVersion: '4.176.0'` for both the dry-run and deploy steps, matching `package.json` and the lockfile. The release-integrity suite checks both workflow inputs against `devDependencies.wrangler`, so the action's downloaded CLI cannot silently lag behind the validated repository toolchain.


## Change-aware Operations Browser required-check continuity — 2026-12-22

A workflow-only PR exposed a required-check naming gap. When the caller job in `.github/workflows/ci.yml` skipped the reusable Operations Browser workflow for a confirmed non-browser change, GitHub reported only the short `Operations Browser Journey` caller check. The live `main-protection` ruleset requires the fully-qualified reusable-workflow check `Operations Browser Journey / Account, Settings and guest browser journey`, so the required context was absent and the PR remained blocked despite all applicable CI/security jobs passing.

The caller now always invokes the reusable workflow and passes two explicit booleans: whether the browser journey applies, and whether change classification/build prerequisites were completed consistently. The reusable workflow always emits the fully-qualified child check. It runs the actual account/Settings/guest browser journey when applicable; it emits a successful no-op only when classification succeeded, the browser journey was correctly classified as unnecessary, and the production-build job was skipped as expected. If classification fails or the build result conflicts with the classification, the child check fails closed instead of reporting success.

This preserves the exact required context without running Chromium or installing application dependencies for documentation/workflow-only changes. It also prevents skipped change-detection/build prerequisites from being mistaken for a passed browser check. The release-integrity suite covers this caller/callee contract.

## Live recheck — 2027-01-02

The live repository and environment settings were re-read after external approvals were recorded.

| Setting | `main-protection` (ID `25641648`) | `dev-protection` (ID `29004837`) | `cloudflare-production` |
|---|---|---|---|
| Enforcement | Active | Active | Environment protection active |
| Branch target | `refs/heads/main` | `refs/heads/dev` | Custom policy names `main` |
| Required status checks | Eight contexts; strict policy enabled | Eight contexts; strict policy enabled | N/A |
| Pull-request rule | Present; one approval required | Present; zero approvals required | N/A |
| Non-fast-forward protection | Present | Present | N/A |
| Deletion protection | Present | Present | N/A |
| Bypass actors | None | None | Admin bypass disabled |

The live `dev-protection` ruleset now includes deletion, non-fast-forward, pull-request, update and the eight required CI/security contexts. The live `main-protection` ruleset retains all eight required contexts and now requires one approving review with no bypass actor. The `cloudflare-production` environment now has a custom `main` deployment-branch policy and admin bypass disabled.

Environment secret values were not requested or read. This live read-back does not prove live AWS/KMS configuration, live provider credentials, tenant migration readiness or deployment health. Those remain operational verification evidence rather than repository ruleset configuration.

This snapshot was superseded by the post-PR #1420 live recheck below: the current main ruleset has zero required approvals, matching the current dev policy.

## Live recheck after PR #1420 — 2027-01-02

The PR merged into `dev` at `313b08b8e56696787508b97c53ea04a0e72a7548`. Exact-merge-SHA push workflows [Pull Request CI #53311215802](https://github.com/armave/portfolio-terminal/actions/runs/53311215802) and [Security & Workflow Validation #53311215974](https://github.com/armave/portfolio-terminal/actions/runs/53311215974) completed successfully. The change classifier identified the merge diff as documentation-only; application validation, build, coverage and browser-smoke jobs were skipped. The Operations Browser Journey and new-commit secret scan passed.

The live rulesets were re-read after the PR merge:

| Setting | `main-protection` (ID `25641648`) | `dev-protection` (ID `29004837`) |
|---|---|---|
| Enforcement / target | Active; `~DEFAULT_BRANCH` (`main`) | Active; `refs/heads/dev` |
| Required status checks | Eight contexts; strict | Eight contexts; strict |
| Pull-request rule | Required; 0 approvals | Required; 0 approvals; extra approval for unattributed changes disabled |
| Deletion / non-fast-forward rules | All present | All present |
| Bypass actors | None | None |
| Current connection bypass capability | Never | Never |

The zero-approval rule is the current solo-maintainer policy. It permits a PR author to merge without an independent review after required checks pass; this is a documented residual review risk, not an administrator bypass. Both branches remain PR-gated and require the listed automated contexts.

The `cloudflare-production` environment has a custom deployment-branch policy for `main`, an active branch-policy protection rule, and administrator bypass disabled. No required environment reviewer is configured. Environment secret values were not read. This confirms the branch restriction only; it does not prove AWS/KMS readiness or authorize tenant financial-data activation.

The repository reference payloads now contain no bypass actors. Both rulesets retain deletion, non-fast-forward, pull-request and required-check rules. The read-only live recheck and payload validation are recorded here; no production deployment or tenant-data operation occurred.

## Required-context continuity for classified changes

PR [#1421](https://github.com/armave/portfolio-terminal/pull/1421) exposed that the required production-build and browser-smoke jobs were reported as skipped for a successfully classified docs/test-only change. The live `dev-protection` ruleset requires both exact contexts, so the PR remained blocked despite every applicable check passing.

The workflow now separates the resource-intensive build/browser execution jobs from the required status contexts. The required contexts always run a small outcome gate: they pass when classification succeeds and either the applicable job succeeds or a non-applicable job is correctly skipped; classifier failures, invalid classifications, unexpected skips, and failed applicable jobs fail closed. This preserves strict PR protection without bypassing rules or pretending skipped app validation ran.

## Protected merge-path correction — 2027-01-02

The same PR demonstrated that the active `update` rule is GitHub's **Restrict updates** rule. With no bypass actors, it blocked normal PR merges even when every required context passed. The `pull_request` rule already requires changes to be associated with a PR, so the `update` rule was removed from both live rulesets and both versioned references. Deletion/non-fast-forward protection, required PRs, all eight strict checks, and empty bypass lists remain active. This restores the normal PR merge path without granting an administrator or actor bypass.
