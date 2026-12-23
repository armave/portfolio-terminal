import { describe, expect, it, vi } from 'vitest';
import {
  consumeAutomaticRepairAttemptMarker,
  repairBrowserProfile
} from './browserProfileRepairRuntime';

function createRegistration(scope: string) {
  return {
    scope,
    unregister: vi.fn(async () => true)
  } as unknown as ServiceWorkerRegistration & { unregister: ReturnType<typeof vi.fn> };
}

describe('browser profile repair', () => {
  it('unregisters only the exact app scope and deletes only its Workbox precache', async () => {
    const registration = createRegistration('https://example.test/portfolio-terminal/');
    const deleteCache = vi.fn(async () => true);
    const reload = vi.fn();
    const result = await repairBrowserProfile({
      appBaseUrl: '/portfolio-terminal/',
      origin: 'https://example.test',
      getServiceWorkerRegistration: vi.fn(async () => registration),
      getCacheNames: vi.fn(async () => [
        'workbox-precache-v2-https://example.test/portfolio-terminal/',
        'workbox-precache-v2-https://example.test/another-app/',
        'workbox-runtime-v2',
        'portfolio-terminal-user-cache'
      ]),
      deleteCache,
      reload,
      now: () => 12345
    });

    expect(registration.unregister).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith(
      'workbox-precache-v2-https://example.test/portfolio-terminal/'
    );
    expect(result).toMatchObject({
      serviceWorkerUnregistered: true,
      precacheCachesDeleted: 1,
      reloadUrl: 'https://example.test/portfolio-terminal/?_pt_repair=12345'
    });
    expect(reload).toHaveBeenCalledWith(result.reloadUrl);
  });

  it('does not unregister a broader/root service worker', async () => {
    const registration = createRegistration('https://example.test/');
    const reload = vi.fn();

    const result = await repairBrowserProfile({
      appBaseUrl: '/portfolio-terminal/',
      origin: 'https://example.test',
      getServiceWorkerRegistration: async () => registration,
      getCacheNames: async () => [],
      deleteCache: vi.fn(),
      reload,
      now: () => 1
    });

    expect(registration.unregister).not.toHaveBeenCalled();
    expect(result.serviceWorkerUnregistered).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('still reloads when service-worker or Cache Storage APIs fail', async () => {
    const reload = vi.fn();

    const result = await repairBrowserProfile({
      appBaseUrl: '/portfolio-terminal/',
      origin: 'https://example.test',
      getServiceWorkerRegistration: async () => { throw new Error('blocked'); },
      getCacheNames: async () => { throw new Error('blocked'); },
      deleteCache: vi.fn(),
      reload,
      now: () => 987
    });

    expect(result.serviceWorkerUnregistered).toBe(false);
    expect(result.precacheCachesDeleted).toBe(0);
    expect(reload).toHaveBeenCalledWith('https://example.test/portfolio-terminal/?_pt_repair=987');
  });

  it('preserves other app caches and local data APIs are never accessed', async () => {
    const getCacheNames = vi.fn(async () => [
      'workbox-precache-v2-https://example.test/portfolio-terminal/',
      'workbox-precache-v2-https://example.test/other/'
    ]);
    const deleteCache = vi.fn(async () => false);
    const reload = vi.fn();

    await repairBrowserProfile({
      appBaseUrl: '/portfolio-terminal/',
      origin: 'https://example.test',
      getServiceWorkerRegistration: async () => undefined,
      getCacheNames,
      deleteCache,
      reload,
      now: () => 2
    });

    expect(deleteCache).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith(
      'workbox-precache-v2-https://example.test/portfolio-terminal/'
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('redacts browser API exception details from repair diagnostics', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sentinel = 'https://broker.example/private?token=diagnostic-secret';
    try {
      await repairBrowserProfile({
        appBaseUrl: '/portfolio-terminal/',
        origin: 'https://example.test',
        getServiceWorkerRegistration: async () => { throw new Error(sentinel); },
        getCacheNames: async () => { throw new Error(sentinel); },
        deleteCache: vi.fn(),
        reload: vi.fn()
      });
      const output = warnSpy.mock.calls.flat().join(' ');
      expect(output).toContain('"type":"client_diagnostic"');
      expect(output).toContain('"category":"startup"');
      expect(output).toContain('"errorClass":"generic-error"');
      expect(output).not.toContain('broker.example');
      expect(output).not.toContain('diagnostic-secret');
    } finally {
      warnSpy.mockRestore();
    }
  });

});

describe('automatic browser repair marker', () => {
  it('adds a one-shot marker only to automatic repair reloads', async () => {
    const reload = vi.fn();
    await repairBrowserProfile({
      automatic: true,
      appBaseUrl: '/portfolio-terminal/',
      origin: 'https://example.test',
      getServiceWorkerRegistration: async () => undefined,
      getCacheNames: async () => [],
      deleteCache: vi.fn(),
      reload,
      now: () => 42
    });

    expect(reload).toHaveBeenCalledWith(
      'https://example.test/portfolio-terminal/?_pt_repair=42&_pt_auto_repair=1'
    );
  });

  it('consumes the marker while preserving unrelated query parameters and hash', () => {
    const replaceUrl = vi.fn();
    const attempted = consumeAutomaticRepairAttemptMarker(
      'https://example.test/portfolio-terminal/?theme=dark&_pt_auto_repair=1#balance',
      replaceUrl
    );

    expect(attempted).toBe(true);
    expect(replaceUrl).toHaveBeenCalledWith('/portfolio-terminal/?theme=dark#balance');
  });

  it('reloads even when a browser repair API promise never settles', async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    try {
      const repair = repairBrowserProfile({
        operationTimeoutMs: 10,
        appBaseUrl: '/portfolio-terminal/',
        origin: 'https://example.test',
        getServiceWorkerRegistration: () => new Promise(() => undefined),
        getCacheNames: async () => [],
        deleteCache: vi.fn(),
        reload,
        now: () => 99
      });

      await vi.advanceTimersByTimeAsync(10);
      await expect(repair).resolves.toMatchObject({
        serviceWorkerUnregistered: false,
        precacheCachesDeleted: 0,
        reloadUrl: 'https://example.test/portfolio-terminal/?_pt_repair=99'
      });
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not alter a normal page URL without the one-shot marker', () => {
    const replaceUrl = vi.fn();
    const attempted = consumeAutomaticRepairAttemptMarker(
      'https://example.test/portfolio-terminal/?theme=dark#balance',
      replaceUrl
    );

    expect(attempted).toBe(false);
    expect(replaceUrl).not.toHaveBeenCalled();
  });
});
