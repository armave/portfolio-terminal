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

export interface NetAssetsPeriodChange {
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
