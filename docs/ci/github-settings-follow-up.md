# GitHub repository settings — manual administrator steps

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
- Add the intended required reviewer(s) for production deployment approval.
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

### Production release acceptance — implementation follow-up

The **Production release acceptance** job in `.github/workflows/ci.yml` runs for main-targeting PR open, synchronize, reopen, and description-edit events. Description edits rerun full applicable CI in the same PR concurrency group, replacing any older run for that PR. The required **Static validation and unit tests** job waits for the gate and fails closed when the acceptance result is not `success`; validation runs again rather than reusing stale check results. PRs targeting `dev` remain evidence-free.

The main ruleset reference includes **Production release acceptance** as an additional explicit context; the dev reference intentionally excludes it. The live main ruleset has not yet been updated with that standalone context, but merge enforcement is provided by the existing required quality context. Repository-content changes cannot mutate live GitHub rulesets or bypass actors.
