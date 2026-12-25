import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'scripts/**/*.test.mjs', 'worker/brokerStreamStore.test.js', 'worker/freedomSanitizers.test.js', 'worker/freedomStreamRoutes.test.js', 'worker/freedomStreamTickets.test.js', 'worker/freedomStreamProxy.test.js', 'worker/freedomAccountRoutes.test.js', 'worker/stateRoutes.test.js', 'worker/freedomMarketDataRoutes.test.js', 'worker/brokerNetAssetsScheduler.test.js', 'worker/tenantRoutes.test.js', 'worker.test.js', 'user-auth.test.js', 'tenant-state-store.test.js', 'tenant-key-service.test.js'],
    silent: true,
    coverage: {
      provider: 'v8',
      include: [
        'src/domain/accountPermissions.ts',
        'src/domain/brokerTransactionReconciliation.ts',
        'src/domain/closedHistoryFeeAudit.ts',
        'src/domain/closedHistoryFees.ts',
        'src/domain/closedTradeAllocation.ts',
        'src/domain/closedTradeAttribution.ts',
        'src/domain/freedomCashflows.ts',
        'src/domain/guestPortfolio.ts',
        'src/domain/portfolioLotJournal.ts',
        'src/domain/portfolioTransactionJournal.ts',
        'src/domain/portfolioTransactions.ts',
        'src/domain/saleCostBasis.ts',
        'src/store/portfolioDefaults.ts',
        'src/store/portfolioMigrations.ts',
        'src/store/portfolioStore.ts',
        'src/store/portfolioUpdateFastPath.ts',
        'src/store/portfolioLiveQuoteMutation.ts',
        'src/store/portfolioSubscriptions.ts',
        'src/application/history/tradesHistorySyncRuntime.ts',
        'worker.js',
        'worker/auth.js',
        'worker/rateLimit.js',
        'worker/tradenetErrors.js',
        'worker/tradenetLogin.js',
        'worker/httpSecurity.js',
        'worker/tradenetWs.js',
        'worker/tenantDirectorySchema.js',
        'worker/cloudRecordChunking.js',
        'worker/freedomSocketBroker.js',
        'worker/brokerStreamStore.js',
        'worker/freedomRoutes.js',
        'worker/freedomSanitizers.js',
        'worker/freedomStreamRoutes.js',
        'worker/freedomStreamTickets.js',
        'worker/freedomStreamProxy.js',
        'worker/freedomAccountRoutes.js',
        'worker/freedomMarketDataRoutes.js',
        'worker/stateRoutes.js',
        'worker/tenantRoutes.js',
        'worker/authRoutes.js',
        'worker/marketProxyRoutes.js',
        'state-store.js',
        'tenant-state-store.js',
        'tenant-key-service.js',
        'safeServerDiagnostics.js',
        'src/domain/brokerNetAssetsHistory.ts',
        'src/domain/brokerReconciliationMatching.ts',
        'src/domain/marginRisk.ts',
        'src/domain/portfolioPerformance.ts',
        'src/domain/portfolioPerformanceIntegration.ts',
        'src/store/commands/cashCushionCommands.ts',
        'src/store/commands/positionCommands.ts',
        'worker/**/*.js'
      ],
      reporter: ['text', 'json', 'json-summary'],
      reportsDirectory: './coverage',
      thresholds: {
        lines: 80,
        statements: 80,
        functions: 85,
        branches: 70
      }
    }
  },
  server: {
    hmr: {
      protocol: 'ws',
      host: 'localhost',
    }
  }
});
