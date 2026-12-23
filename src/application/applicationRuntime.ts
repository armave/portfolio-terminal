import type { AuthSessionController } from './authSessionController';
import type { SyncController } from './syncController';
import type { MarketDataController } from './marketDataController';
import type { NavigationController } from './navigationController';
export interface ApplicationRuntime {
  auth: AuthSessionController;
  sync: SyncController;
  marketData: MarketDataController;
  navigation: NavigationController;
}
