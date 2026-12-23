import { describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../services/api';
import {
  createAuthSessionController,
  createAuthSessionStateStore
} from './authSessionController';

const admin: AuthUser = {
  id: 'admin-1',
  name: 'Admin',
  role: 'admin',
  language: 'en',
  createdAt: '2026-01-01T00:00:00.000Z'
};

describe('auth session controller', () => {
  it('publishes the current session and notifies subscribers without duplicating state ownership', () => {
    const state = createAuthSessionStateStore();
    const listener = vi.fn();
    const unsubscribe = state.subscribe(listener);

    state.setCurrentUser(admin);
    state.setCurrentUser(admin);
    state.setCurrentUser(null);

    expect(listener.mock.calls.map(([user]) => user)).toEqual([null, admin, null]);
    expect(state.getCurrentUser()).toBeNull();
    unsubscribe();
    state.setCurrentUser(admin);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('delegates session operations and converts preview failures into safe UI results', async () => {
    const state = createAuthSessionStateStore(admin);
    const dependencies = {
      state,
      publishCurrentUser: vi.fn(async () => admin),
      requireAdmin: vi.fn(async () => true),
      saveGatewaySecret: vi.fn(async () => true),
      logout: vi.fn(async () => undefined),
      startGuestPreview: vi.fn(async () => { throw new Error('Preview unavailable'); }),
      returnToAdminPreview: vi.fn(async () => undefined),
      continueOffline: vi.fn(async () => undefined),
      retryStartup: vi.fn(async () => undefined),
      repairBrowserCache: vi.fn(async () => undefined)
    };
    const controller = createAuthSessionController(dependencies);

    await expect(controller.publishCurrentUser()).resolves.toBe(admin);
    await expect(controller.requireAdmin('export backups')).resolves.toBe(true);
    await expect(controller.saveGatewaySecret('test-secret')).resolves.toBe(true);
    await expect(controller.startGuestPreview('guest-1')).resolves.toBe('Preview unavailable');
    await expect(controller.returnToAdminPreview()).resolves.toBeUndefined();
    await controller.logout();
    await controller.continueOffline();
    await controller.retryStartup();
    await controller.repairBrowserCache();

    expect(dependencies.startGuestPreview).toHaveBeenCalledWith('guest-1');
    expect(dependencies.logout).toHaveBeenCalledTimes(1);
    expect(state.getCurrentUser()).toBe(admin);
  });
});
