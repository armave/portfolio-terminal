import type { ApplicationRuntime } from './applicationRuntime';
import type { AuthUser } from '../services/api';

export function createLazyApplicationRuntime(load: () => Promise<ApplicationRuntime>): ApplicationRuntime {
  let runtime: ApplicationRuntime | null = null;
  let pending: Promise<ApplicationRuntime> | null = null;
  const resolve = (): Promise<ApplicationRuntime> => {
    if (runtime) return Promise.resolve(runtime);
    if (!pending) {
      pending = load().then((value) => { runtime = value; return value; }).catch((error) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };

  return {
    auth: {
      getCurrentUser: () => runtime?.auth.getCurrentUser() ?? null,
      setCurrentUser: (user: AuthUser | null) => { void resolve().then((value) => value.auth.setCurrentUser(user)).catch(() => undefined); },
      subscribe: (listener) => {
        let active = true;
        let unsubscribe: (() => void) | null = null;
        void resolve().then((value) => { if (active) unsubscribe = value.auth.subscribe(listener); }).catch(() => undefined);
        return () => { active = false; unsubscribe?.(); };
      },
      publishCurrentUser: () => resolve().then((value) => value.auth.publishCurrentUser()),
      requireAdmin: (action) => resolve().then((value) => value.auth.requireAdmin(action)),
      saveGatewaySecret: (secret) => resolve().then((value) => value.auth.saveGatewaySecret(secret)),
      logout: () => resolve().then((value) => value.auth.logout()),
      startGuestPreview: (userId) => resolve().then((value) => value.auth.startGuestPreview(userId)),
      returnToAdminPreview: () => resolve().then((value) => value.auth.returnToAdminPreview()),
      continueOffline: () => resolve().then((value) => value.auth.continueOffline()),
      retryStartup: () => resolve().then((value) => value.auth.retryStartup()),
      repairBrowserCache: () => resolve().then((value) => value.auth.repairBrowserCache())
    },
    sync: {
      requestManualSync: () => resolve().then((value) => value.sync.requestManualSync()),
      requestPageData: (view, trigger, section) => resolve().then((value) => value.sync.requestPageData(view, trigger, section)),
      pushCloudState: (force, immediate) => resolve().then((value) => value.sync.pushCloudState(force, immediate)),
      syncCloudState: (mode, options) => resolve().then((value) => value.sync.syncCloudState(mode, options)),
      savePortfolioSettings: (settings) => resolve().then((value) => value.sync.savePortfolioSettings(settings)),
      resetPortfolioSettings: () => resolve().then((value) => value.sync.resetPortfolioSettings()),
      saveBrokerRules: (values) => resolve().then((value) => value.sync.saveBrokerRules(values)),
      resetBrokerRules: () => resolve().then((value) => value.sync.resetBrokerRules()),
      saveApiKeys: (secret) => resolve().then((value) => value.sync.saveApiKeys(secret)),
      changeRefreshInterval: (intervalMs, refreshNow) => resolve().then((value) => value.sync.changeRefreshInterval(intervalMs, refreshNow)),
      exportBackup: () => resolve().then((value) => value.sync.exportBackup()),
      resetWorkspace: () => resolve().then((value) => value.sync.resetWorkspace()),
      importBackup: (file) => resolve().then((value) => value.sync.importBackup(file))
    },
    marketData: {
      refreshLivePrices: (force) => resolve().then((value) => value.marketData.refreshLivePrices(force)),
      startFreedomAccountStream: (sessionKey) => resolve().then((value) => value.marketData.startFreedomAccountStream(sessionKey)),
      syncBrokerNetAssetsHistory: () => resolve().then((value) => value.marketData.syncBrokerNetAssetsHistory()),
      getNetAssetsBackfillStatus: () => runtime?.marketData.getNetAssetsBackfillStatus() ?? { syncing: false, remainingCount: 0 },
      subscribeNetAssetsBackfillStatus: (listener) => {
        let active = true;
        let unsubscribe: (() => void) | null = null;
        void resolve().then((value) => { if (active) unsubscribe = value.marketData.subscribeNetAssetsBackfillStatus(listener); }).catch(() => undefined);
        return () => { active = false; unsubscribe?.(); };
      },
      onNetAssetsPeriodChanged: (change) => { void resolve().then((value) => value.marketData.onNetAssetsPeriodChanged(change)).catch(() => undefined); },
      setQuoteRefreshInterval: (intervalMs) => resolve().then((value) => value.marketData.setQuoteRefreshInterval(intervalMs)),
      refreshNow: () => resolve().then((value) => value.marketData.refreshNow()),
      loadMarketHistory: (request) => resolve().then((value) => value.marketData.loadMarketHistory(request))
    },
    navigation: {
      navigate: (view) => resolve().then((value) => value.navigation.navigate(view)),
      resolveShortcut: (intent) => runtime?.navigation.resolveShortcut(intent) ?? null,
      getActiveView: () => runtime?.navigation.getActiveView() ?? 'BALANCE',
      scrollWorkspace: () => { void resolve().then((value) => value.navigation.scrollWorkspace()).catch(() => undefined); }
    }
  };
}
