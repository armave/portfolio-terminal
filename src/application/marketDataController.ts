export interface NetAssetsBackfillStatus {
  syncing: boolean;
  remainingCount: number;
}

export interface MarketDataStatusStore {
  getStatus(): NetAssetsBackfillStatus;
  setStatus(status: NetAssetsBackfillStatus): void;
  subscribe(listener: (status: NetAssetsBackfillStatus) => void): () => void;
}

export function createMarketDataStatusStore(
  initialStatus: NetAssetsBackfillStatus = { syncing: false, remainingCount: 0 }
): MarketDataStatusStore {
  let status = initialStatus;
  const listeners = new Set<(status: NetAssetsBackfillStatus) => void>();
  return {
    getStatus: () => status,
    setStatus: (next) => {
      if (status.syncing === next.syncing && status.remainingCount === next.remainingCount) return;
      status = next;
      for (const listener of [...listeners]) listener(status);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      listener(status);
      return () => listeners.delete(listener);
    }
  };
}

interface NetAssetsPeriodChange {
  period: 'week' | 'month' | 'quarter' | 'half-year' | 'ytd' | 'year' | 'three-years' | 'all' | 'custom';
  startDate?: string;
  endDate?: string;
}

export interface MarketDataControllerDependencies {
  refreshLivePrices(force?: boolean): Promise<unknown>;
  startFreedomAccountStream(sessionKey: string): Promise<boolean>;
  syncBrokerNetAssetsHistory(): Promise<unknown>;
  status: MarketDataStatusStore;
  onNetAssetsPeriodChanged(change: NetAssetsPeriodChange): void;
  setQuoteRefreshInterval(intervalMs: string): number;
  refreshNow(): Promise<unknown>;
}

export interface MarketDataController {
  refreshLivePrices(force?: boolean): Promise<unknown>;
  startFreedomAccountStream(sessionKey: string): Promise<boolean>;
  syncBrokerNetAssetsHistory(): Promise<unknown>;
  getNetAssetsBackfillStatus(): NetAssetsBackfillStatus;
  subscribeNetAssetsBackfillStatus(listener: (status: NetAssetsBackfillStatus) => void): () => void;
  onNetAssetsPeriodChanged(change: NetAssetsPeriodChange): void;
  setQuoteRefreshInterval(intervalMs: string): Promise<number>;
  refreshNow(): Promise<unknown>;
}

export function createMarketDataController(
  dependencies: MarketDataControllerDependencies
): MarketDataController {
  return {
    refreshLivePrices: (force) => dependencies.refreshLivePrices(force),
    startFreedomAccountStream: (sessionKey) => dependencies.startFreedomAccountStream(sessionKey),
    syncBrokerNetAssetsHistory: () => dependencies.syncBrokerNetAssetsHistory(),
    getNetAssetsBackfillStatus: () => dependencies.status.getStatus(),
    subscribeNetAssetsBackfillStatus: (listener) => dependencies.status.subscribe(listener),
    onNetAssetsPeriodChanged: (change) => dependencies.onNetAssetsPeriodChanged(change),
    setQuoteRefreshInterval: async (intervalMs) => dependencies.setQuoteRefreshInterval(intervalMs),
    refreshNow: () => dependencies.refreshNow()
  };
}


import type { FreedomExecutedTrade } from '../types/freedomTrade';
import type { FreedomAccountStreamRuntime } from '../services/freedomAccountStreamRuntime';
import type { FreedomQuoteStreamRuntime } from '../services/freedomQuoteStreamRuntime';
import type { FreedomAccountStreamAppDependencies } from '../services/freedomAccountStreamAppRuntime';
import type { FreedomQuoteStreamAppRuntimeDependencies } from '../services/freedomQuoteStreamAppRuntime';
import { setFreedomQuoteStreamStatus } from '../services/freedomQuoteStreamStatus';
import { launchBackgroundTask } from '../services/launchBackgroundTask';

export interface TradeNetStreamControllerDependencies {
  getCurrentSessionKey(): string;
  isAdmin(): boolean;
  createAccountTicket: FreedomAccountStreamAppDependencies['createTicket'];
  buildAccountSocketUrl: FreedomAccountStreamAppDependencies['buildSocketUrl'];
  loadSavedBrokerExecutions: () => FreedomExecutedTrade[];
  getCurrentBrokerExecutions: () => FreedomExecutedTrade[];
  createQuoteTicket: FreedomQuoteStreamAppRuntimeDependencies['createTicket'];
  buildQuoteSocketUrl: FreedomQuoteStreamAppRuntimeDependencies['buildSocketUrl'];
  nextRequestSequence: FreedomQuoteStreamAppRuntimeDependencies['nextRequestSequence'];
  recordQuote: FreedomQuoteStreamAppRuntimeDependencies['recordQuote'];
  renderAfterUpdate: FreedomQuoteStreamAppRuntimeDependencies['renderAfterUpdate'];
  logAppMessage(message: string): void;
  logStreamWarning(message?: string): void;
  showBlockedNotice(message: string): void;
  launchBackgroundTask?: typeof launchBackgroundTask;
  now?: () => number;
  loadAccountStreamRuntime?: (
    configuration: FreedomAccountStreamAppDependencies
  ) => Promise<FreedomAccountStreamRuntime>;
  loadQuoteStreamRuntime?: (
    configuration: FreedomQuoteStreamAppRuntimeDependencies
  ) => Promise<FreedomQuoteStreamRuntime>;
}

export interface TradeNetStreamController {
  getAccountStreamRuntime(): Promise<FreedomAccountStreamRuntime>;
  getQuoteStreamRuntime(): Promise<FreedomQuoteStreamRuntime>;
  startAccountStreamForSession(sessionKey: string): Promise<boolean>;
  ensureAccountStreamStarted(sessionKey: string): Promise<boolean>;
  startQuoteStream(tickers: string[], sessionKey: string): Promise<boolean>;
  stopAccountStream(): void;
  stopQuoteStream(): void;
}

/**
 * Owns lazy TradeNet WebSocket creation and lifecycle for the authenticated
 * account generation. Session checks stay adjacent to the socket start paths
 * so an old account's pending ticket cannot start a stream in a new session.
 */
export function createTradeNetStreamController(
  dependencies: TradeNetStreamControllerDependencies
): TradeNetStreamController {
  let accountRuntimePromise: Promise<FreedomAccountStreamRuntime> | null = null;
  let quoteRuntimePromise: Promise<FreedomQuoteStreamRuntime> | null = null;
  let lastBlockedNoticeAt = 0;
  const now = dependencies.now ?? Date.now;
  const launch = dependencies.launchBackgroundTask ?? launchBackgroundTask;

  const reportLoginBlocked = (message?: string): void => {
    const timestamp = now();
    dependencies.logStreamWarning(message);
    // Account and quote streams can fail together; show one actionable notice.
    if (timestamp - lastBlockedNoticeAt < 30_000) return;
    lastBlockedNoticeAt = timestamp;
    dependencies.showBlockedNotice(
      message || 'TradeNet login is blocked. Use broker password recovery or contact broker support; automatic stream retries are paused until the provider retry window ends.'
    );
  };

  const getAccountStreamRuntime = (): Promise<FreedomAccountStreamRuntime> => {
    if (!accountRuntimePromise) {
      const configuration: FreedomAccountStreamAppDependencies = {
        createTicket: dependencies.createAccountTicket,
        buildSocketUrl: dependencies.buildAccountSocketUrl,
        getCurrentSessionKey: dependencies.getCurrentSessionKey,
        isAdmin: dependencies.isAdmin,
        loadSavedBrokerExecutions: dependencies.loadSavedBrokerExecutions,
        getCurrentBrokerExecutions: dependencies.getCurrentBrokerExecutions,
        onStatus: (status, message) => {
          if (status === 'connected') {
            dependencies.logAppMessage('[System]: Live TradeNet portfolio and orders streams connected.');
          } else if (status === 'reconnecting') {
            dependencies.logStreamWarning(message);
          } else if (status === 'blocked') {
            reportLoginBlocked(message);
          }
        }
      };
      accountRuntimePromise = (dependencies.loadAccountStreamRuntime
        ? dependencies.loadAccountStreamRuntime(configuration)
        : import('../services/freedomAccountStreamAppRuntime').then(({ createFreedomAccountStreamAppRuntime }) =>
          createFreedomAccountStreamAppRuntime(configuration)
        )).catch((error: unknown) => {
          accountRuntimePromise = null;
          throw error;
        });
    }
    return accountRuntimePromise;
  };

  const getQuoteStreamRuntime = (): Promise<FreedomQuoteStreamRuntime> => {
    if (!quoteRuntimePromise) {
      const configuration: FreedomQuoteStreamAppRuntimeDependencies = {
        createTicket: dependencies.createQuoteTicket,
        buildSocketUrl: dependencies.buildQuoteSocketUrl,
        getCurrentSessionKey: dependencies.getCurrentSessionKey,
        nextRequestSequence: dependencies.nextRequestSequence,
        recordQuote: dependencies.recordQuote,
        renderAfterUpdate: dependencies.renderAfterUpdate,
        onStatus: (status, message) => {
          setFreedomQuoteStreamStatus(status, message);
          if (status === 'connected') {
            dependencies.logAppMessage('[System]: Live TradeNet quote stream connected.');
          } else if (status === 'reconnecting') {
            dependencies.logStreamWarning(message);
          } else if (status === 'blocked') {
            reportLoginBlocked(message);
          }
        }
      };
      quoteRuntimePromise = (dependencies.loadQuoteStreamRuntime
        ? dependencies.loadQuoteStreamRuntime(configuration)
        : import('../services/freedomQuoteStreamAppRuntime').then(({ createFreedomQuoteStreamAppRuntime }) =>
          createFreedomQuoteStreamAppRuntime(configuration)
        )).catch((error: unknown) => {
          quoteRuntimePromise = null;
          throw error;
        });
    }
    return quoteRuntimePromise;
  };

  return {
    getAccountStreamRuntime,
    getQuoteStreamRuntime,
    startAccountStreamForSession: async (sessionKey) => {
      const currentSessionKey = dependencies.getCurrentSessionKey();
      if (!dependencies.isAdmin() || !sessionKey.startsWith('admin:') || currentSessionKey !== sessionKey) {
        return false;
      }

      const runtime = await getAccountStreamRuntime();
      if (!dependencies.isAdmin() || dependencies.getCurrentSessionKey() !== sessionKey) return false;
      return runtime.start(sessionKey);
    },
    ensureAccountStreamStarted: async (sessionKey) => {
      const runtime = await getAccountStreamRuntime();
      if (!dependencies.isAdmin() || dependencies.getCurrentSessionKey() !== sessionKey) return false;
      launch(
        () => runtime.start(sessionKey),
        (error) => dependencies.logStreamWarning(error instanceof Error ? error.message : String(error))
      );
      return true;
    },
    startQuoteStream: async (tickers, sessionKey) => {
      const runtime = await getQuoteStreamRuntime();
      if (dependencies.getCurrentSessionKey() !== sessionKey) {
        runtime.stop();
        return true;
      }
      // PONG proves transport liveness, not fresh q data for every symbol.
      // Keep the bounded REST snapshot below as the per-symbol freshness backstop.
      launch(
        () => runtime.start(tickers, sessionKey),
        (error) => dependencies.logStreamWarning(error instanceof Error ? error.message : String(error))
      );
      return runtime.isConnected();
    },
    stopAccountStream: () => {
      if (accountRuntimePromise) {
        void accountRuntimePromise.then((runtime) => runtime.stop()).catch(() => undefined);
      }
    },
    stopQuoteStream: () => {
      if (quoteRuntimePromise) {
        void quoteRuntimePromise.then((runtime) => runtime.stop()).catch(() => undefined);
      }
    }
  };
}
