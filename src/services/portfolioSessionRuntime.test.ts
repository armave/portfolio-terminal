import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitUiEvent } from '../ui/uiEventBus';
import type { AuthUser } from './api';
import {
  createPortfolioSessionRuntime,
  type PortfolioSessionRuntimeDependencies
} from './portfolioSessionRuntime';

const adminUser: AuthUser = {
  id: 'admin-a',
  name: 'Administrator',
  role: 'admin',
  language: 'en',
  createdAt: '2026-01-01T00:00:00.000Z'
};

const guestUser: AuthUser = {
  id: 'guest-a',
  name: 'Guest',
  role: 'guest',
  language: 'en',
  createdAt: '2026-01-01T00:00:00.000Z'
};

function createFixture(initialRole: AuthUser['role'] | null = 'admin', initialId: string | null = 'admin-a') {
  let role = initialRole;
  let accountId = initialId;
  let canWriteCloudState = initialRole === 'admin';
  const calls: string[] = [];

  const dependencies: PortfolioSessionRuntimeDependencies = {
    getCurrentUser: vi.fn(async () => guestUser),
    getAccountRole: () => role,
    getAccountId: () => accountId,
    setAccountRole: vi.fn((nextRole: AuthUser['role'] | null) => {
      role = nextRole;
      calls.push(`role:${nextRole ?? 'none'}`);
    }),
    setAccountId: vi.fn((nextId: string | null) => {
      accountId = nextId;
      calls.push(`account:${nextId ?? 'none'}`);
    }),
    setCloudWritePermission: vi.fn((allowed: boolean) => {
      canWriteCloudState = allowed;
      calls.push(`cloud-write:${allowed}`);
    }),
    setSessionIdentity: vi.fn((identity: string | null) => calls.push(`identity:${identity ?? 'none'}`)),
    cancelPendingApiReads: vi.fn(() => calls.push('cancel-pending-api-reads')),
    clearCloudEncryptionSecretCache: vi.fn(() => calls.push('clear-encryption-cache')),
    clearPendingCloudWrite: vi.fn(() => calls.push('clear-cloud-write-timer')),
    activateWorkspaceStorage: vi.fn(async (user: AuthUser) => {
      calls.push('activate-storage:' + (user.role === 'admin' ? 'owner' : 'guest:' + user.id));
    }),
    clearWorkspaceForSignedOutSession: vi.fn(async () => {
      calls.push('clear-workspace-on-auth-failure');
    }),
    emitUserChanged: vi.fn((user: AuthUser | null) => calls.push(user ? `user:${user.role}:${user.id}` : 'user:none')),
    showAuthContainer: vi.fn(() => calls.push('show-auth-container')),
    showToast: vi.fn((message: string, tone: 'error') => calls.push(`toast:${tone}:${message}`)),
    translate: vi.fn((message: string) => { calls.push(`translate:${message}`); return message; }),
    logSafeDiagnostic: vi.fn(() => calls.push('safe-auth-diagnostic')),
    logoutAccount: vi.fn(async () => { calls.push('logout-api'); }),
    clearSavedGatewaySecret: vi.fn(() => calls.push('clear-saved-secret')),
    persistGatewaySecret: vi.fn(async () => {
      calls.push('persist-secret');
      return true;
    }),
    clearStoreGatewaySecret: vi.fn(() => calls.push('clear-store-secret')),
    reloadPage: vi.fn(() => calls.push('reload'))
  };

  return {
    dependencies,
    calls,
    getState: () => ({ role, accountId, canWriteCloudState })
  };
}

describe('portfolio session runtime', () => {
  let unbindLogout: (() => void) | undefined;

  afterEach(() => {
    unbindLogout?.();
    unbindLogout = undefined;
  });

  it('switches to the guest storage scope after revoking cloud writes', async () => {
    const fixture = createFixture();
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    const user = await runtime.publishCurrentUser();

    expect(user).toEqual(guestUser);
    expect(fixture.getState()).toEqual({
      role: 'guest',
      accountId: 'guest-a',
      canWriteCloudState: false
    });
    expect(fixture.calls).toEqual([
      'cloud-write:false',
      'cancel-pending-api-reads',
      'clear-encryption-cache',
      'clear-cloud-write-timer',
      'identity:guest:guest-a',
      'role:guest',
      'account:guest-a',
      'activate-storage:guest:guest-a',
      'user:guest:guest-a'
    ]);
  });

  it('enables administrator writes when switching from a guest without clearing guest workspace state', async () => {
    const fixture = createFixture('guest', 'guest-a');
    fixture.dependencies.getCurrentUser = vi.fn(async () => adminUser);
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    const user = await runtime.publishCurrentUser();

    expect(user).toEqual(adminUser);
    expect(fixture.getState()).toEqual({
      role: 'admin',
      accountId: 'admin-a',
      canWriteCloudState: true
    });
    expect(fixture.dependencies.activateWorkspaceStorage).toHaveBeenCalledWith(adminUser);
    expect(fixture.dependencies.cancelPendingApiReads).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearPendingCloudWrite).toHaveBeenCalledTimes(1);
    expect(fixture.calls).toContain('cloud-write:false');
    expect(fixture.calls).toContain('activate-storage:owner');
    expect(fixture.calls).toContain('cloud-write:true');
    expect(fixture.calls[fixture.calls.length - 1]).toBe('user:admin:admin-a');
  });

  it('waits for the shared workspace activation before enabling administrator writes', async () => {
    const fixture = createFixture(null, null);
    fixture.dependencies.getCurrentUser = vi.fn(async () => adminUser);
    let finishActivation: (() => void) | undefined;
    fixture.dependencies.activateWorkspaceStorage = vi.fn(async () => {
      await new Promise<void>((resolve) => { finishActivation = resolve; });
    });
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    const firstPublish = runtime.publishCurrentUser();
    await vi.waitFor(() => expect(finishActivation).toBeTypeOf('function'));
    const secondPublish = runtime.publishCurrentUser();

    await Promise.resolve();
    expect(fixture.getState().canWriteCloudState).toBe(false);
    expect(fixture.dependencies.emitUserChanged).not.toHaveBeenCalled();
    expect(fixture.dependencies.activateWorkspaceStorage).toHaveBeenCalledTimes(1);

    finishActivation?.();
    const [firstUser, secondUser] = await Promise.all([firstPublish, secondPublish]);
    expect(firstUser).toBeNull();
    expect(secondUser).toEqual(adminUser);
    expect(fixture.getState().canWriteCloudState).toBe(true);
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledWith(adminUser);
  });

  it('does not let a slow administrator activation re-enable writes after a newer guest login', async () => {
    const fixture = createFixture(null, null);
    fixture.dependencies.getCurrentUser = vi.fn(async () => adminUser);
    let finishAdminActivation: (() => void) | undefined;
    fixture.dependencies.activateWorkspaceStorage = vi.fn(async (user: AuthUser) => {
      if (user.role === 'admin') {
        await new Promise<void>((resolve) => { finishAdminActivation = resolve; });
      }
    });
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    const staleAdminPublish = runtime.publishCurrentUser();
    await vi.waitFor(() => expect(finishAdminActivation).toBeTypeOf('function'));

    fixture.dependencies.getCurrentUser = vi.fn(async () => guestUser);
    const currentGuestPublish = runtime.publishCurrentUser();
    await expect(currentGuestPublish).resolves.toEqual(guestUser);

    finishAdminActivation?.();
    await expect(staleAdminPublish).resolves.toBeNull();
    expect(fixture.getState()).toEqual({
      role: 'guest',
      accountId: 'guest-a',
      canWriteCloudState: false
    });
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledWith(guestUser);
    expect(fixture.calls).not.toContain('cloud-write:true');
  });

  it('does not invalidate caches or clear workspace for a repeated identity notification', async () => {
    const fixture = createFixture('guest', 'guest-a');
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    await runtime.publishCurrentUser();

    expect(fixture.dependencies.clearCloudEncryptionSecretCache).not.toHaveBeenCalled();
    expect(fixture.dependencies.cancelPendingApiReads).not.toHaveBeenCalled();
    expect(fixture.dependencies.setSessionIdentity).not.toHaveBeenCalled();
    expect(fixture.dependencies.clearPendingCloudWrite).not.toHaveBeenCalled();
    expect(fixture.dependencies.activateWorkspaceStorage).not.toHaveBeenCalled();
  });

  it('clears account permissions and invalidates the session when identity lookup fails', async () => {
    const fixture = createFixture();
    fixture.dependencies.getCurrentUser = vi.fn(async () => {
      throw new Error('Authentication service unavailable');
    });
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    const user = await runtime.publishCurrentUser();

    expect(user).toBeNull();
    expect(fixture.getState()).toEqual({
      role: null,
      accountId: null,
      canWriteCloudState: false
    });
    expect(fixture.dependencies.setSessionIdentity).toHaveBeenCalledWith(null);
    expect(fixture.dependencies.cancelPendingApiReads).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearPendingCloudWrite).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearWorkspaceForSignedOutSession).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledWith(null);
  });

  it('does not publish a stale auth failure after a newer login starts during offline cleanup', async () => {
    const fixture = createFixture();
    let lookupCount = 0;
    fixture.dependencies.getCurrentUser = vi.fn(async () => {
      lookupCount += 1;
      if (lookupCount === 1) throw new Error('Authentication service unavailable');
      return guestUser;
    });

    let finishCleanup: (() => void) | undefined;
    fixture.dependencies.clearWorkspaceForSignedOutSession = vi.fn(async () => {
      await new Promise<void>((resolve) => { finishCleanup = resolve; });
    });
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    const staleFailure = runtime.publishCurrentUser();
    await vi.waitFor(() => expect(finishCleanup).toBeTypeOf('function'));

    await expect(runtime.publishCurrentUser()).resolves.toEqual(guestUser);
    finishCleanup?.();
    await expect(staleFailure).resolves.toBeNull();

    expect(fixture.getState()).toEqual({
      role: 'guest',
      accountId: 'guest-a',
      canWriteCloudState: false
    });
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledWith(guestUser);
  });

  it('allows administrator-only operations for an admin session', async () => {
    const fixture = createFixture();
    fixture.dependencies.getCurrentUser = vi.fn(async () => adminUser);
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    await expect(runtime.requireAdmin('export backups')).resolves.toBe(true);
    expect(fixture.dependencies.showToast).not.toHaveBeenCalled();
  });

  it('rejects administrator-only operations for a guest session', async () => {
    const fixture = createFixture();
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);

    await expect(runtime.requireAdmin('export backups')).resolves.toBe(false);
    expect(fixture.dependencies.showToast).toHaveBeenCalledWith(
      'Only administrators can export backups.',
      'error'
    );
  });

  it('invalidates the active session and workspace before a pending remote logout settles', async () => {
    const fixture = createFixture();
    let finishLogout: ((error?: Error) => void) | undefined;
    fixture.dependencies.logoutAccount = vi.fn(() => new Promise<void>((resolve, reject) => {
      finishLogout = (error) => error ? reject(error) : resolve();
      fixture.calls.push('logout-api');
    }));
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);
    unbindLogout = runtime.bindLogout();

    emitUiEvent('auth:logout');
    await vi.waitFor(() => expect(finishLogout).toBeTypeOf('function'));

    expect(fixture.getState()).toEqual({ role: null, accountId: null, canWriteCloudState: false });
    expect(fixture.dependencies.setSessionIdentity).toHaveBeenCalledWith(null);
    expect(fixture.dependencies.cancelPendingApiReads).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearCloudEncryptionSecretCache).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearPendingCloudWrite).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearWorkspaceForSignedOutSession).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.emitUserChanged).toHaveBeenCalledWith(null);
    expect(fixture.dependencies.showAuthContainer).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearSavedGatewaySecret).not.toHaveBeenCalled();
    expect(fixture.dependencies.reloadPage).not.toHaveBeenCalled();

    finishLogout?.(new Error('PT16_REMOTE_LOGOUT_FAILURE_SENTINEL'));
    await vi.waitFor(() => expect(fixture.dependencies.reloadPage).toHaveBeenCalledTimes(1));
    expect(fixture.dependencies.clearSavedGatewaySecret).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.persistGatewaySecret).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.clearStoreGatewaySecret).toHaveBeenCalledTimes(1);
    expect(fixture.dependencies.showToast).toHaveBeenCalledWith('Could not sign out cleanly.', 'error');
    expect(JSON.stringify(vi.mocked(fixture.dependencies.showToast).mock.calls))
      .not.toContain('PT16_REMOTE_LOGOUT_FAILURE_SENTINEL');
  });

  it('does not let a late remote logout clear or reload a newer authenticated session', async () => {
    const fixture = createFixture();
    let finishLogout: ((error?: Error) => void) | undefined;
    fixture.dependencies.logoutAccount = vi.fn(() => new Promise<void>((resolve, reject) => {
      finishLogout = (error) => error ? reject(error) : resolve();
      fixture.calls.push('logout-api');
    }));
    fixture.dependencies.getCurrentUser = vi.fn(async () => adminUser);
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);
    unbindLogout = runtime.bindLogout();

    emitUiEvent('auth:logout');
    await vi.waitFor(() => expect(finishLogout).toBeTypeOf('function'));
    expect(fixture.getState().role).toBeNull();
    await expect(runtime.publishCurrentUser()).resolves.toEqual(adminUser);
    expect(fixture.getState()).toEqual({ role: 'admin', accountId: 'admin-a', canWriteCloudState: true });

    finishLogout?.(new Error('PT16_SUPERSEDED_LOGOUT_SENTINEL'));
    await vi.waitFor(() => expect(fixture.dependencies.logSafeDiagnostic).toHaveBeenCalled());
    expect(fixture.getState()).toEqual({ role: 'admin', accountId: 'admin-a', canWriteCloudState: true });
    expect(fixture.dependencies.clearSavedGatewaySecret).not.toHaveBeenCalled();
    expect(fixture.dependencies.persistGatewaySecret).not.toHaveBeenCalled();
    expect(fixture.dependencies.clearStoreGatewaySecret).not.toHaveBeenCalled();
    expect(fixture.dependencies.reloadPage).not.toHaveBeenCalled();
    expect(fixture.dependencies.showToast).not.toHaveBeenCalled();
    expect(fixture.dependencies.emitUserChanged).toHaveBeenLastCalledWith(adminUser);
  });

  it('redacts remote logout errors while safely diagnosing and completing local sign-out', async () => {
    const fixture = createFixture();
    const sensitiveMessage = 'Authorization: Bearer secret-value https://worker.example/logout?token=private';
    const remoteError = new Error(sensitiveMessage);
    fixture.dependencies.logoutAccount = vi.fn(async () => {
      fixture.calls.push('logout-api');
      throw remoteError;
    });
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);
    unbindLogout = runtime.bindLogout();

    emitUiEvent('auth:logout');

    await vi.waitFor(() => expect(fixture.dependencies.reloadPage).toHaveBeenCalledTimes(1));

    expect(fixture.dependencies.logSafeDiagnostic).toHaveBeenCalledWith(remoteError);
    expect(fixture.dependencies.translate).toHaveBeenCalledWith('Could not sign out cleanly.');
    expect(fixture.dependencies.showToast).toHaveBeenCalledWith('Could not sign out cleanly.', 'error');
    expect(JSON.stringify(vi.mocked(fixture.dependencies.showToast).mock.calls)).not.toContain(sensitiveMessage);
    expect(fixture.calls.slice(-4)).toEqual([
      'clear-saved-secret',
      'persist-secret',
      'clear-store-secret',
      'reload'
    ]);
  });

  it('removes the logout listener when disposed', () => {
    const fixture = createFixture();
    const runtime = createPortfolioSessionRuntime(fixture.dependencies);
    unbindLogout = runtime.bindLogout();
    unbindLogout();
    unbindLogout = undefined;

    emitUiEvent('auth:logout');

    expect(fixture.dependencies.logoutAccount).not.toHaveBeenCalled();
    expect(fixture.dependencies.reloadPage).not.toHaveBeenCalled();
  });
});
