# Per-module financial and store coverage policy

## Baseline provenance

The initial per-module floors are measured from the successful **Pull Request CI** run [#6059](https://github.com/armave/portfolio-terminal/actions/runs/48032297267) on development commit [`d580b36f84663b4db7ad84554bdc6a65a6307d95`](https://github.com/armave/portfolio-terminal/commit/d580b36f84663b4db7ad84554bdc6a65a6307d95), captured on **2026-12-08**. The policy records both the measured baseline and the enforced minimum in [`module-coverage-gates.json`](module-coverage-gates.json).

The `worker/tradenetLogin.js` module baseline was measured from the V8 coverage output in PR CI run [#6766](https://github.com/armave/portfolio-terminal/actions/runs/50021901954) on exact commit [`caa323fc8d0c3aa2456b9e6c14622a66a90f8840`](https://github.com/armave/portfolio-terminal/commit/caa323fc8d0c3aa2456b9e6c14622a66a90f8840), captured on **2026-12-17**. Its entry stores module-specific `baselineSource` metadata so existing module baselines retain their original provenance.

The new `worker/tenantDirectorySchema.js`, `worker/cloudRecordChunking.js`, and `worker/freedomSocketBroker.js` baselines were measured from successful PR CI run [#50958415618](https://github.com/armave/portfolio-terminal/actions/runs/50958415618) on exact commit [`8212a74c182a037c100049a33f7905a8c6fe113e`](https://github.com/armave/portfolio-terminal/commit/8212a74c182a037c100049a33f7905a8c6fe113e), captured on **2026-12-22**. Each new entry records this `baselineSource` provenance and uses a per-metric minimum 2–3 percentage points below its measured value.

The live-quote snapshot transformer baseline was measured from PR CI run [#7548](https://github.com/armave/portfolio-terminal/actions/runs/51227915460) on exact commit [`336e16e48eac584e8853c6d5f977a2ef3bd25c10`](https://github.com/armave/portfolio-terminal/commit/336e16e48eac584e8853c6d5f977a2ef3bd25c10), captured on **2026-12-23**. The same report refreshed the `portfolioStore.ts` baseline after the extraction and recorded the unchanged Trades history coordinator coverage under its new application-layer path.

The Freedom route decomposition and v3 broker-stream ownership baseline was measured from successful PR CI run [#51572220638](https://github.com/armave/portfolio-terminal/actions/runs/51572220638) on exact commit [`52927ab60d3476de1e17870206760f9437da0986`](https://github.com/armave/portfolio-terminal/commit/52927ab60d3476de1e17870206760f9437da0986), captured on **2026-12-24**. This report records fresh baselines for `worker.js`, `state-store.js`, `worker/brokerStreamStore.js`, the `worker/freedomRoutes.js` composition root, and all four extracted Freedom modules. New-module minimums are set 2–3 percentage points below the measured values; all pre-existing minimums are retained unchanged. The stream proxy/ticket extraction and refreshed Worker route coverage baselines were measured from successful PR CI run [#51744902855](https://github.com/armave/portfolio-terminal/actions/runs/51744902855) on exact commit [`5443cee844ac1469c092596753365911cccfc911`](https://github.com/armave/portfolio-terminal/commit/5443cee844ac1469c092596753365911cccfc911), captured on **2026-12-25**. This report refreshes `freedomAccountRoutes.js`, `freedomStreamRoutes.js`, `stateRoutes.js`, and `tenantRoutes.js`, and adds measured baselines for `freedomStreamProxy.js` and `freedomStreamTickets.js`. New and refreshed minimums are measured minus 2–3 percentage points, except where the requested 80% stream-branch target requires an 80% floor; no existing floor is weakened.

This is a fresh report from the exact development base used for the implementation. The production baseline was independently checked against [main CI run #6053](https://github.com/armave/portfolio-terminal/actions/runs/48031474995) on commit [`b1cea8d44b98c7fa1d8cabcab1c36b9d3cd67b62`](https://github.com/armave/portfolio-terminal/commit/b1cea8d44b98c7fa1d8cabcab1c36b9d3cd67b62); every configured main-branch module also met these minimums. The older [aggregate coverage baseline](coverage-baseline-2026-11-17.md) remains a historical record.

## Scope

The policy currently protects 39 production modules across financial calculations, transaction history, portfolio persistence, synchronization, and Worker/DO authorization and broker-integration boundaries:

- Financial transaction, lot, journal, cost-basis, fee, cashflow, and attribution modules.
- Canonical portfolio store, migration, subscription, and Trades history synchronization modules.
- Cloudflare Worker and Durable Object implementation.

`src/domain/accountPermissions.ts` and `src/store/portfolioDefaults.ts` remain in the aggregate V8 coverage report but do not receive separate percentage floors because their current instrumented denominators are very small (four lines/six branches and one line/one branch respectively). A small code change would make their percentages unstable. Their tests and the aggregate threshold remain enforced.

## Measured baseline and minimums

Each cell shows **measured baseline / enforced minimum**. Values are percentages. Minimums are intentionally below the current baseline to allow small refactors while blocking material coverage regressions.

| Module | Lines | Statements | Functions | Branches |
|---|---:|---:|---:|---:|
| `worker.js` | 91.61 / 76 | 85.97 / 73 | 75.86 / 74 | 82.93 / 65 |
| `state-store.js` | 85.91 / 77 | 83.33 / 73 | 90.79 / 81 | 79.36 / 72 |
| `state-store.js` | 79.13 / 77 | 75.43 / 73 | 83.27 / 81 | 74.33 / 72 |
| `worker/auth.js` | 100.00 / 97 | 100.00 / 97 | 100.00 / 97 | 91.66 / 89 |
| `worker/rateLimit.js` | 96.00 / 93 | 89.65 / 87 | 100.00 / 97 | 85.00 / 82 |
| `worker/tradenetErrors.js` | 100.00 / 97 | 98.24 / 96 | 100.00 / 97 | 88.88 / 86 |
| `worker/tradenetLogin.js` | 96.49 / 94 | 93.24 / 91 | 100.00 / 98 | 87.07 / 85 |
| `worker/tradenetWs.js` | 100.00 / 97 | 100.00 / 97 | 100.00 / 97 | 87.50 / 85 |
| `worker/httpSecurity.js` | 100.00 / 98 | 100.00 / 98 | 100.00 / 98 | 100.00 / 98 |
| `worker/authRoutes.js` | 98.63 / 95.63 | 97.59 / 94.59 | 100.00 / 97 | 91.07 / 88.07 |
| `worker/marketProxyRoutes.js` | 94.73 / 91.73 | 89.33 / 86.33 | 70.83 / 67.83 | 80.73 / 77.73 |
| `worker/tenantDirectorySchema.js` | 99.02 / 97 | 91.59 / 89 | 100.00 / 98 | 93.95 / 91 |
| `worker/cloudRecordChunking.js` | 100.00 / 98 | 98.55 / 96 | 100.00 / 98 | 97.72 / 95 |
| `worker/freedomSocketBroker.js` | 96.62 / 94 | 94.94 / 92 | 100.00 / 98 | 96.42 / 94 |
| `worker/brokerStreamStore.js` | 86.19 / 85 | 82.19 / 82 | 90.00 / 85 | 79.12 / 75 |
| `worker/freedomRoutes.js` | 100.00 / 76 | 100.00 / 73 | 100.00 / 74 | 100.00 / 65 |
| `worker/freedomSanitizers.js` | 97.61 / 95 | 94.15 / 92 | 100.00 / 98 | 81.67 / 79 |
| `worker/freedomStreamRoutes.js` | 92.85 / 90.35 | 92.10 / 89.60 | 90.00 / 87.50 | 80.68 / 80.00 |
| `worker/freedomStreamProxy.js` | 91.35 / 88.85 | 87.90 / 85.40 | 88.40 / 85.90 | 80.12 / 80.00 |
| `worker/freedomStreamTickets.js` | 100.00 / 97.50 | 97.22 / 94.72 | 87.50 / 85.00 | 90.21 / 87.71 |
| `worker/freedomAccountRoutes.js` | 92.96 / 90.46 | 93.18 / 90.68 | 100.00 / 97.50 | 92.85 / 90.35 |
| `worker/stateRoutes.js` | 100.00 / 97.50 | 100.00 / 97.50 | 100.00 / 97.50 | 100.00 / 97.50 |
| `worker/tenantRoutes.js` | 99.01 / 96.51 | 98.43 / 95.93 | 100.00 / 97.50 | 96.22 / 93.72 |
| `worker/freedomMarketDataRoutes.js` | 84.80 / 82 | 82.94 / 80 | 75.00 / 72 | 80.14 / 78 |
| `src/domain/brokerTransactionReconciliation.ts` | 97.59 / 95 | 94.05 / 92 | 92.55 / 90 | 85.02 / 82 |
| `src/domain/closedHistoryFeeAudit.ts` | 85.56 / 83 | 83.25 / 80 | 100.00 / 98 | 70.52 / 68 |
| `src/domain/closedHistoryFees.ts` | 98.55 / 96 | 95.21 / 93 | 97.61 / 95 | 82.86 / 80 |
| `src/domain/closedTradeAllocation.ts` | 100.00 / 98 | 96.15 / 94 | 87.50 / 85 | 97.22 / 94 |
| `src/domain/closedTradeAttribution.ts` | 95.58 / 93 | 95.27 / 92 | 96.00 / 94 | 78.48 / 75 |
| `src/domain/freedomCashflows.ts` | 91.18 / 89 | 87.00 / 84 | 100.00 / 98 | 80.06 / 77 |
| `src/domain/guestPortfolio.ts` | 96.80 / 94 | 95.17 / 92 | 95.23 / 92 | 83.63 / 80 |
| `src/domain/portfolioLotJournal.ts` | 80.59 / 78 | 81.54 / 79 | 95.23 / 93 | 76.52 / 74 |
| `src/domain/portfolioTransactionJournal.ts` | 92.09 / 90 | 86.62 / 84 | 100.00 / 98 | 84.56 / 82 |
| `src/domain/portfolioTransactions.ts` | 90.17 / 88 | 89.94 / 87 | 100.00 / 98 | 84.93 / 82 |
| `src/domain/saleCostBasis.ts` | 87.87 / 85 | 87.50 / 85 | 100.00 / 98 | 85.14 / 82 |
| `src/store/portfolioMigrations.ts` | 100.00 / 98 | 98.41 / 96 | 100.00 / 98 | 68.18 / 65 |
| `src/store/portfolioStore.ts` | 91.49 / 89 | 87.51 / 85 | 92.99 / 88 | 79.14 / 76 |
| `src/store/portfolioLiveQuoteMutation.ts` | 98.55 / 96 | 98.70 / 96 | 100.00 / 98 | 95.00 / 92 |
| `src/store/portfolioSubscriptions.ts` | 67.34 / 64 | 60.71 / 58 | 25.00 / 22 | 100.00 / 98 |
| `src/application/history/tradesHistorySyncRuntime.ts` | 98.55 / 96 | 97.33 / 94 | 100.00 / 98 | 80.00 / 77 |

## Enforcement behavior

The existing **Coverage baseline and thresholds** GitHub Actions job consumes the coverage summary artifact produced by the one full Vitest execution. It now performs both the existing aggregate check and the module-specific check using that same artifact; tests are not run a second time.

The module checker:

- Requires exactly one report entry for every configured module. A missing or ambiguous duplicate path fails closed.
- Requires a finite percentage from 0% through 100% for every configured metric.
- Fails when any module falls below its own lines, statements, functions, or branches minimum, even when aggregate coverage remains above its floor.
- Prints a per-module current/minimum table and blocking findings in the Actions job summary.
- Keeps unconfigured modules out of the module-specific check; their coverage still contributes to the unchanged aggregate thresholds.

The same command runs in the full local CI script after `npm run test:coverage`. Run it directly with `npm run check:module-coverage` when a fresh `coverage/coverage-summary.json` already exists.

## Maintaining the policy

1. Add tests for new financial, persistence, reconciliation, or authorization behavior before changing thresholds.
2. Inspect the per-file results in the coverage artifact from the exact PR head or merge candidate. Do not use the historical baseline when a newer successful report exists.
3. Add newly covered production modules to both `vitest.config.ts` and `module-coverage-gates.json`; the policy test verifies that every configured path belongs to the V8 source set.
4. Update the measured baseline and minimum together only when the new baseline is evidence-backed. Explain threshold changes in the PR, and do not lower a floor merely to conceal an uncovered regression.
5. Preserve the existing aggregate floors (80% lines, 80% statements, 85% functions, and 70% branches). Per-module gates complement rather than replace them.

Coverage is an indicator of exercised code paths, not proof of financial correctness, broker compatibility, or production account behavior.
