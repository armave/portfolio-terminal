interface StartupAuthStatus {
  setupRequired: boolean;
}

/**
 * Read-only startup work that can overlap with PWA update discovery.
 * It deliberately does not publish identity or activate account-scoped storage.
 */
export type PortfolioStartupPreparation =
  | { status: 'authenticated'; secret: string }
  | { status: 'unauthenticated'; secret: string; setupRequired: boolean }
  | { status: 'failed'; error: unknown };

export interface PortfolioStartupRuntimeDependencies {
  isInitialized: () => boolean;
  setInitialized: (initialized: boolean) => void;
  restoreGatewaySecret: () => Promise<string>;
  validateGatewaySecret: (secret: string) => Promise<boolean>;
  getAuthStatus: () => Promise<StartupAuthStatus>;
  clearSavedGatewaySecret: () => void;
  persistGatewaySecret: () => Promise<boolean>;
  loadBrokerRules: () => void;
  clearUnresolvedWorkspace: () => void;
  showBalanceView: () => void;
  hideStartupLoading: () => void;
  showAuthContainer: () => void;
  hideAuthContainer: () => void;
  startApp: (secret: string) => Promise<void>;
  /** Signal that no authenticated workspace/cloud pull is pending on the auth screen. */
  onUnauthenticatedStartupSettled?: () => void;
  onStartupFailure: (error: unknown) => void;
}

export interface PortfolioStartupRuntime {
  prepareStartup: () => Promise<PortfolioStartupPreparation>;
  initApp: (preparation?: Promise<PortfolioStartupPreparation>) => Promise<void>;
}

/**
 * Coordinates first-load credential restoration and auth fallback. The
 * read-only preparation may run alongside service-worker discovery; identity
 * publication, workspace activation, and portfolio hydration remain ordered.
 */
export function createPortfolioStartupRuntime(
  dependencies: PortfolioStartupRuntimeDependencies
): PortfolioStartupRuntime {
  const prepareStartup = async (): Promise<PortfolioStartupPreparation> => {
    try {
      const secret = await dependencies.restoreGatewaySecret();
      if (secret && await dependencies.validateGatewaySecret(secret)) {
        return { status: 'authenticated', secret };
      }
      const authStatus = await dependencies.getAuthStatus();
      return { status: 'unauthenticated', secret, setupRequired: authStatus.setupRequired };
    } catch (error) {
      // Preserve the existing distinction between invalid credentials and an
      // unavailable validation service. A transport failure never clears a secret.
      return { status: 'failed', error };
    }
  };

  const initApp = async (
    preparation?: Promise<PortfolioStartupPreparation>
  ): Promise<void> => {
    if (dependencies.isInitialized()) return;

    try {
      const prepared = await (preparation ?? prepareStartup());
      if (prepared.status === 'failed') throw prepared.error;

      if (prepared.status === 'authenticated') {
        dependencies.setInitialized(true);
        dependencies.hideAuthContainer();
        // validateGatewaySecret has already warmed the existing in-memory auth
        // identity cache, so publishCurrentUser can reuse it without another /me read.
        await dependencies.startApp(prepared.secret);
      } else {
        // Delay credential cleanup and UI/workspace effects until the PWA update
        // decision is complete and this prepared result is actually consumed.
        if (prepared.secret && !prepared.setupRequired) {
          dependencies.clearSavedGatewaySecret();
          await dependencies.persistGatewaySecret();
        }
        dependencies.loadBrokerRules();
        // Do not render a cached administrator workspace while identity is unresolved.
        dependencies.clearUnresolvedWorkspace();
        dependencies.showBalanceView();
        dependencies.hideStartupLoading();
        dependencies.showAuthContainer();
        dependencies.onUnauthenticatedStartupSettled?.();
      }
    } catch (error) {
      dependencies.setInitialized(false);
      dependencies.onStartupFailure(error);
    }
  };

  return { prepareStartup, initApp };
}
