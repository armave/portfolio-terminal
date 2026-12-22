import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPrivacySafeMetricsStore } from './privacySafeOperationalMetrics';
import {
  createPortfolioAuthenticatedStartupRuntime,
  type AuthenticatedStartupRole,
  type PortfolioAuthenticatedStartupDependencies
} from './portfolioAuthenticatedStartupRuntime';

function createFixture(role: AuthenticatedStartupRole = 'admin', secret = 'valid-secret') {
  const calls: string[] = [];
  const trackedSymbols: string[] = [];
  let currentRole = role;
  const dependencies: PortfolioAuthenticatedStartupDependencies = {
    beginWorkspaceActivation: vi.fn(() => calls.push('begin-workspace-activation')),
    loadBrokerRules: vi.fn(() => calls.push('load-rules')),
    publishCurrentUser: vi.fn(async () => {
      calls.push('publish-user');
      return currentRole ? { role: currentRole } : null;
    }),
    clearAccountIdentity: vi.fn(() => { calls.push('clear-identity'); currentRole = null; }),
    initializeOfflineHistoryStorage: vi.fn(async () => { calls.push('initialize-offline-history'); }),
    setGatewaySecret: vi.fn((value) => calls.push(`secret:${value}`)),
    getAccountRole: () => currentRole,
    getActiveView: () => 'COMBINED',
    preloadDeskChunks: vi.fn((view) => calls.push(`preload:${view}`)),
    getTrackedQuoteSymbols: () => [...trackedSymbols],
    refreshNewTrackedQuotes: vi.fn(async (tickers) => calls.push(`delta-quotes:${tickers.join(',')}`)),
    pullGuestPortfolioSnapshot: vi.fn(async () => calls.push('pull-guest-snapshot')),
    importSavedAdminWorkspace: vi.fn(() => calls.push('import-admin-workspace')),
    applyOvernightRollover: vi.fn(() => calls.push('rollover')),
    pullSharedCloudState: vi.fn(async () => calls.push('pull-shared-cloud')),
    getInitialQuoteRefreshInterval: vi.fn((accountRole) => {
      calls.push(`resolve-interval:${accountRole ?? 'none'}`);
      return accountRole === 'guest' ? 'guest-interval' : 'admin-interval';
    }),
    setQuoteRefreshInterval: vi.fn((interval) => { calls.push(`set-interval:${interval}`); return 0; }),
    configureAdminRollover: vi.fn((enabled) => calls.push(`rollover-timer:${enabled}`)),
    beginInitialQuoteRefresh: vi.fn(() => calls.push('quote-refresh-start')),
    showGuestBalanceView: vi.fn(() => calls.push('guest-balance')),
    showSavedAdminView: vi.fn(() => calls.push('saved-admin-view')),
    scrollWorkspace: vi.fn(() => calls.push('scroll')),
    refreshLivePrices: vi.fn(async () => calls.push('refresh-quotes')),
    finishInitialQuoteRefresh: vi.fn(() => calls.push('quote-refresh-finish')),
    renderBoardAnalystConsensus: vi.fn(() => calls.push('analyst-consensus')),
    recoverPendingCloudWrites: vi.fn(async () => { calls.push('recover-cloud-writes'); }),
    onWorkspaceSyncSettled: vi.fn(() => calls.push('workspace-sync-settled')),
    hideStartupLoading: vi.fn(() => calls.push('hide-loading')),
    reportBackgroundStartupError: vi.fn((task, error) => calls.push(`background-error:${task}:${String(error)}`))
  };
  const runtime = createPortfolioAuthenticatedStartupRuntime(dependencies);
  return {
    calls,
    trackedSymbols,
    dependencies,
    runtime,
    start: () => runtime.startApp(secret)
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('portfolio authenticated startup runtime', () => {
  it('shows the saved admin workspace before waiting for background quotes and pending writes', async () => {
    const fixture = createFixture('admin');

    await fixture.start();

    expect(fixture.calls.slice(0, 15)).toEqual([
      'begin-workspace-activation', 'publish-user', 'load-rules', 'secret:valid-secret',
      'pull-shared-cloud', 'preload:COMBINED', 'import-admin-workspace', 'rollover',
      'resolve-interval:admin', 'set-interval:admin-interval', 'rollover-timer:true',
      'quote-refresh-start', 'saved-admin-view', 'scroll', 'hide-loading'
    ]);
    expect(fixture.dependencies.hideStartupLoading).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.initializeOfflineHistoryStorage).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(fixture.dependencies.pullSharedCloudState).toHaveBeenCalledTimes(1);
      expect(fixture.dependencies.finishInitialQuoteRefresh).toHaveBeenCalledTimes(1);
      expect(fixture.dependencies.renderBoardAnalystConsensus).toHaveBeenCalledTimes(1);
      expect(fixture.dependencies.recoverPendingCloudWrites).toHaveBeenCalledTimes(1);
    });
    expect(fixture.calls.indexOf('pull-shared-cloud')).toBeLessThan(fixture.calls.indexOf('hide-loading'));
    expect(fixture.calls.indexOf('hide-loading')).toBeLessThan(fixture.calls.indexOf('refresh-quotes'));
  });

  it('does not fall back to offline startup when a validated account cannot be activated', async () => {
    const fixture = createFixture(null);

    await expect(fixture.start()).rejects.toThrow(
      'The authenticated account could not be activated. Please retry sign-in.'
    );

    expect(fixture.dependencies.initializeOfflineHistoryStorage).not.toHaveBeenCalled();
    expect(fixture.dependencies.loadBrokerRules).not.toHaveBeenCalled();
    expect(fixture.dependencies.importSavedAdminWorkspace).not.toHaveBeenCalled();
    expect(fixture.dependencies.hideStartupLoading).not.toHaveBeenCalled();
  });

  it('re-arms cloud-write suppression before every workspace activation', async () => {
    const fixture = createFixture('admin');

    await fixture.start();
    await vi.waitFor(() => expect(fixture.dependencies.recoverPendingCloudWrites).toHaveBeenCalledTimes(1));

    fixture.calls.length = 0;
    await fixture.runtime.startApp('valid-secret');

    expect(fixture.calls.slice(0, 2)).toEqual([
      'begin-workspace-activation',
      'publish-user'
    ]);
    await vi.waitFor(() => expect(fixture.dependencies.recoverPendingCloudWrites).toHaveBeenCalledTimes(2));
    expect(fixture.dependencies.beginWorkspaceActivation).toHaveBeenCalledTimes(2);
  });

  it('preloads the authenticated target desk before account-scoped IndexedDB hydration', async () => {
    const fixture = createFixture('admin');
    const preparedContext = vi.fn(() => ({ role: 'admin' as const, view: 'BALANCE' }));
    fixture.dependencies.getPreparedStartupContext = preparedContext;

    await fixture.start();

    expect(preparedContext).toHaveBeenCalledWith('valid-secret');
    expect(fixture.calls.indexOf('preload:BALANCE'))
      .toBeLessThan(fixture.calls.indexOf('publish-user'));
    expect(fixture.dependencies.preloadDeskChunks).toHaveBeenCalledWith('COMBINED', 'admin');
  });

  it('starts quotes from the restored local watchlist and fetches only symbols added by the cloud snapshot', async () => {
    const fixture = createFixture('admin');
    fixture.trackedSymbols.push('AAPL');
    let acceptSnapshot!: () => void;
    let finishCloudPull!: () => void;
    (fixture.dependencies.pullSharedCloudState as ReturnType<typeof vi.fn>).mockImplementation(
      (onSnapshotApplied?: () => void) => {
        fixture.calls.push('pull-shared-cloud');
        acceptSnapshot = () => onSnapshotApplied?.();
        return new Promise<void>((resolve) => { finishCloudPull = resolve; });
      }
    );

    await fixture.start();
    await vi.waitFor(() => expect(fixture.dependencies.refreshLivePrices).toHaveBeenCalledTimes(1));
    expect(fixture.calls.indexOf('pull-shared-cloud'))
      .toBeLessThan(fixture.calls.indexOf('refresh-quotes'));
    expect(fixture.dependencies.preloadDeskChunks).toHaveBeenCalledWith('COMBINED', 'admin');
    expect(fixture.dependencies.refreshNewTrackedQuotes).not.toHaveBeenCalled();

    fixture.trackedSymbols.push('MSFT');
    acceptSnapshot();
    await vi.waitFor(() => expect(fixture.dependencies.refreshNewTrackedQuotes).toHaveBeenCalledWith(['MSFT']));
    acceptSnapshot();
    expect(fixture.dependencies.refreshNewTrackedQuotes).toHaveBeenCalledTimes(1);
    finishCloudPull();
    await vi.waitFor(() => expect(fixture.dependencies.recoverPendingCloudWrites).toHaveBeenCalledTimes(1));
  });

  it('starts the remote snapshot immediately after storage activation and defers an immediate commit callback safely', async () => {
    const fixture = createFixture('admin');
    let finishCloudPull!: () => void;
    (fixture.dependencies.pullSharedCloudState as ReturnType<typeof vi.fn>).mockImplementation(
      (onSnapshotApplied?: () => void) => {
        fixture.calls.push('pull-shared-cloud');
        onSnapshotApplied?.();
        return new Promise<void>((resolve) => { finishCloudPull = resolve; });
      }
    );

    await fixture.start();

    expect(fixture.calls.indexOf('publish-user'))
      .toBeLessThan(fixture.calls.indexOf('pull-shared-cloud'));
    expect(fixture.calls.indexOf('pull-shared-cloud'))
      .toBeLessThan(fixture.calls.indexOf('import-admin-workspace'));
    expect(fixture.calls.indexOf('begin-workspace-activation'))
      .toBeLessThan(fixture.calls.indexOf('pull-shared-cloud'));
    await vi.waitFor(() => expect(fixture.dependencies.refreshLivePrices).toHaveBeenCalledTimes(1));
    expect(fixture.dependencies.recoverPendingCloudWrites).not.toHaveBeenCalled();
    expect(fixture.dependencies.onWorkspaceSyncSettled).not.toHaveBeenCalled();

    finishCloudPull();
    await vi.waitFor(() => {
      expect(fixture.dependencies.recoverPendingCloudWrites).toHaveBeenCalledTimes(1);
      expect(fixture.dependencies.onWorkspaceSyncSettled).toHaveBeenCalledTimes(1);
    });
  });

  it('starts initial quotes after snapshot acceptance but keeps writes and PWA readiness gated until the full pull settles', async () => {
    const fixture = createFixture('admin');
    let finishCloudPull!: () => void;
    let acceptSnapshot!: () => void;
    (fixture.dependencies.pullSharedCloudState as ReturnType<typeof vi.fn>).mockImplementation(
      (onSnapshotApplied?: () => void) => {
        acceptSnapshot = () => onSnapshotApplied?.();
        return new Promise<void>((resolve) => { finishCloudPull = resolve; }).then(() => {
          fixture.calls.push('pull-shared-cloud-finished');
        });
      }
    );

    await fixture.start();
    await vi.waitFor(() => expect(fixture.dependencies.pullSharedCloudState).toHaveBeenCalledTimes(1));

    expect(fixture.dependencies.hideStartupLoading).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.refreshLivePrices).not.toHaveBeenCalled();
    expect(fixture.dependencies.recoverPendingCloudWrites).not.toHaveBeenCalled();
    expect(fixture.dependencies.onWorkspaceSyncSettled).not.toHaveBeenCalled();

    acceptSnapshot();
    await vi.waitFor(() => expect(fixture.dependencies.refreshLivePrices).toHaveBeenCalledTimes(1));
    expect(fixture.dependencies.recoverPendingCloudWrites).not.toHaveBeenCalled();
    expect(fixture.dependencies.onWorkspaceSyncSettled).not.toHaveBeenCalled();

    // Duplicate readiness notifications cannot launch a second quote pass.
    acceptSnapshot();
    expect(fixture.dependencies.refreshLivePrices).toHaveBeenCalledTimes(1);

    finishCloudPull();
    await vi.waitFor(() => {
      expect(fixture.dependencies.recoverPendingCloudWrites).toHaveBeenCalledTimes(1);
      expect(fixture.dependencies.onWorkspaceSyncSettled).toHaveBeenCalledTimes(1);
    });

    expect(fixture.calls.indexOf('refresh-quotes'))
      .toBeLessThan(fixture.calls.indexOf('pull-shared-cloud-finished'));
    expect(fixture.calls.indexOf('pull-shared-cloud-finished'))
      .toBeLessThan(fixture.calls.indexOf('recover-cloud-writes'));
  });

  it('signals PWA readiness only after the initial remote snapshot has settled', async () => {
    const fixture = createFixture('admin');
    let finishCloudPull!: () => void;
    (fixture.dependencies.pullSharedCloudState as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<void>((resolve) => { finishCloudPull = resolve; })
    );

    await fixture.start();
    await vi.waitFor(() => expect(fixture.dependencies.pullSharedCloudState).toHaveBeenCalledTimes(1));

    expect(fixture.dependencies.onWorkspaceSyncSettled).not.toHaveBeenCalled();
    finishCloudPull();
    await vi.waitFor(() => expect(fixture.dependencies.onWorkspaceSyncSettled).toHaveBeenCalledTimes(1));
    expect(fixture.calls.indexOf('pull-shared-cloud')).toBeLessThan(fixture.calls.indexOf('workspace-sync-settled'));
  });

  it('does not release queued cloud writes when the initial admin pull is rejected', async () => {
    const fixture = createFixture('admin');
    (fixture.dependencies.pullSharedCloudState as ReturnType<typeof vi.fn>).mockResolvedValue(false);

    await fixture.start();

    await vi.waitFor(() => expect(fixture.dependencies.refreshLivePrices).toHaveBeenCalledTimes(1));
    expect(fixture.dependencies.recoverPendingCloudWrites).not.toHaveBeenCalled();
    expect(fixture.dependencies.reportBackgroundStartupError).not.toHaveBeenCalled();
  });

  it('hydrates the guest-only workspace and restores Balance before background quotes', async () => {
    const fixture = createFixture('guest');

    await fixture.start();

    expect(fixture.dependencies.importSavedAdminWorkspace).not.toHaveBeenCalled();
    expect(fixture.dependencies.pullSharedCloudState).not.toHaveBeenCalled();
    expect(fixture.dependencies.showGuestBalanceView).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.hideStartupLoading).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(fixture.dependencies.pullGuestPortfolioSnapshot).toHaveBeenCalledTimes(1);
      expect(fixture.dependencies.finishInitialQuoteRefresh).toHaveBeenCalledTimes(1);
    });
    expect(fixture.calls.indexOf('pull-guest-snapshot')).toBeLessThan(fixture.calls.indexOf('hide-loading'));
  });

  it('initializes the offline history cache only for unauthenticated startup', async () => {
    const fixture = createFixture(null, '');

    await fixture.start();

    expect(fixture.calls.slice(0, 5)).toEqual([
      'begin-workspace-activation', 'clear-identity', 'initialize-offline-history', 'load-rules', 'secret:'
    ]);
    expect(fixture.dependencies.publishCurrentUser).not.toHaveBeenCalled();
    expect(fixture.dependencies.pullSharedCloudState).not.toHaveBeenCalled();
    expect(fixture.dependencies.hideStartupLoading).toHaveBeenCalledTimes(1);
  });

  it('does not leave the startup shell blocked when the quote refresh never settles', async () => {
    vi.useFakeTimers();
    const fixture = createFixture('admin');
    (fixture.dependencies.refreshLivePrices as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise<void>(() => undefined)
    );

    await fixture.start();
    await Promise.resolve();

    expect(fixture.dependencies.hideStartupLoading).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(fixture.dependencies.recoverPendingCloudWrites).toHaveBeenCalledTimes(1));
    expect(fixture.dependencies.finishInitialQuoteRefresh).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(fixture.dependencies.finishInitialQuoteRefresh).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.reportBackgroundStartupError).toHaveBeenCalledWith(
      'initial-quotes',
      expect.any(Error)
    );
  });
});


describe('snapshot readiness metric', () => {
  it('allows only a coarse, privacy-safe cloud snapshot readiness duration', () => {
    const metrics = createPrivacySafeMetricsStore(() => null);
    const metric = metrics.record('cloud-sync-snapshot', 'success', 1_250, 1_800_000_000_001);
    expect(metric).toEqual({
      timestamp: 1_800_000_000_001,
      category: 'cloud-sync-snapshot',
      outcome: 'success',
      durationBucket: 'under-10s'
    });
  });
});
