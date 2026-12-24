
import { createGuestPortfolioHydrationRuntime, type GuestPortfolioHydrationRuntimeDependencies } from '../services/guestPortfolioHydrationRuntime';

import type { AuthUser } from '../services/api';

export interface AuthSessionStateStore {
  getCurrentUser(): AuthUser | null;
  setCurrentUser(user: AuthUser | null): void;
  subscribe(listener: (user: AuthUser | null) => void): () => void;
}

export function createAuthSessionStateStore(initialUser: AuthUser | null = null): AuthSessionStateStore {
  let currentUser = initialUser;
  const listeners = new Set<(user: AuthUser | null) => void>();
  return {
    getCurrentUser: () => currentUser,
    setCurrentUser: (user) => {
      if (currentUser === user) return;
      currentUser = user;
      for (const listener of [...listeners]) listener(user);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      listener(currentUser);
      return () => listeners.delete(listener);
    }
  };
}

export interface AuthSessionControllerDependencies {
  state: AuthSessionStateStore;
  publishCurrentUser(): Promise<AuthUser | null>;
  requireAdmin(action: string): Promise<boolean>;
  saveGatewaySecret(secret: string): Promise<boolean>;
  logout(): Promise<void>;
  startGuestPreview(userId: string): Promise<void>;
  returnToAdminPreview(): Promise<void>;
  continueOffline(): Promise<void>;
  retryStartup(): Promise<void>;
  repairBrowserCache(): Promise<void>;
}

export interface AuthSessionController extends AuthSessionStateStore {
  publishCurrentUser(): Promise<AuthUser | null>;
  requireAdmin(action: string): Promise<boolean>;
  saveGatewaySecret(secret: string): Promise<boolean>;
  logout(): Promise<void>;
  startGuestPreview(userId: string): Promise<void>;
  returnToAdminPreview(): Promise<void>;
  continueOffline(): Promise<void>;
  retryStartup(): Promise<void>;
  repairBrowserCache(): Promise<void>;
}

/** Commands delegate to the authenticated session owner; this controller never owns account scope or workspace data. */
export function createAuthSessionController(
  dependencies: AuthSessionControllerDependencies
): AuthSessionController {
  return {
    getCurrentUser: () => dependencies.state.getCurrentUser(),
    setCurrentUser: (user) => dependencies.state.setCurrentUser(user),
    subscribe: (listener) => dependencies.state.subscribe(listener),
    publishCurrentUser: () => dependencies.publishCurrentUser(),
    requireAdmin: (action) => dependencies.requireAdmin(action),
    saveGatewaySecret: (secret) => dependencies.saveGatewaySecret(secret),
    logout: () => dependencies.logout(),
    startGuestPreview: (userId) => dependencies.startGuestPreview(userId),
    returnToAdminPreview: () => dependencies.returnToAdminPreview(),
    continueOffline: () => dependencies.continueOffline(),
    retryStartup: () => dependencies.retryStartup(),
    repairBrowserCache: () => dependencies.repairBrowserCache()
  };
}


export interface GuestPortfolioHydrationController {
  pullGuestPortfolioSnapshot(): Promise<boolean>;
}

/** Owns the role-scoped guest projection hydration runtime for the active session. */
export function createGuestPortfolioHydrationController(
  dependencies: GuestPortfolioHydrationRuntimeDependencies
): GuestPortfolioHydrationController {
  const hydration = createGuestPortfolioHydrationRuntime(dependencies);
  return { pullGuestPortfolioSnapshot: () => hydration.pullGuestPortfolioSnapshot() };
}
