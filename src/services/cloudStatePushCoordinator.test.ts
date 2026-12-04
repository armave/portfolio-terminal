import { describe, expect, it, vi } from 'vitest';
import { createCloudStatePushCoordinator } from './cloudStatePushCoordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('cloud state push coordinator', () => {
  it('uses the latest operation when triggers arrive before the first dispatch', async () => {
    const coordinator = createCloudStatePushCoordinator();
    const superseded = vi.fn(async () => true);
    const latest = vi.fn(async ({ announceProgress }: { announceProgress: boolean }) => announceProgress);

    const request = coordinator.run('admin:account:1', superseded, false);
    const joined = coordinator.run('admin:account:1', latest, true);

    expect(joined).toBe(request);
    await expect(request).resolves.toBe(true);
    expect(superseded).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
    expect(latest).toHaveBeenCalledWith({ announceProgress: true });
  });

  it('coalesces a burst into one trailing pass using the latest operation', async () => {
    const coordinator = createCloudStatePushCoordinator();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<boolean>();
    const first = vi.fn(async () => {
      firstStarted.resolve();
      return releaseFirst.promise;
    });
    const superseded = vi.fn(async () => true);
    const latest = vi.fn(async () => true);

    const request = coordinator.run('admin:account:1', first);
    await firstStarted.promise;
    const joined = coordinator.run('admin:account:1', superseded, true);
    const latestJoined = coordinator.run('admin:account:1', latest);

    expect(joined).toBe(request);
    expect(latestJoined).toBe(request);
    expect(first).toHaveBeenCalledTimes(1);
    expect(superseded).not.toHaveBeenCalled();

    releaseFirst.resolve(true);
    await expect(request).resolves.toBe(true);

    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('preserves foreground progress intent on the coalesced follow-up', async () => {
    const coordinator = createCloudStatePushCoordinator();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<boolean>();
    const observed: boolean[] = [];
    const first = vi.fn(async ({ announceProgress }: { announceProgress: boolean }) => {
      observed.push(announceProgress);
      firstStarted.resolve();
      return releaseFirst.promise;
    });
    const followUp = vi.fn(async ({ announceProgress }: { announceProgress: boolean }) => {
      observed.push(announceProgress);
      return true;
    });

    const request = coordinator.run('admin:account:1', first, false);
    await firstStarted.promise;
    coordinator.run('admin:account:1', followUp, true);
    coordinator.run('admin:account:1', followUp, false);

    releaseFirst.resolve(true);
    await expect(request).resolves.toBe(true);

    expect(observed).toEqual([false, true]);
  });

  it('keeps different authenticated sessions independent', async () => {
    const coordinator = createCloudStatePushCoordinator();
    const releaseFirst = deferred<boolean>();
    const firstStarted = deferred<void>();
    const first = vi.fn(async () => {
      firstStarted.resolve();
      return releaseFirst.promise;
    });
    const second = vi.fn(async () => true);

    const firstRequest = coordinator.run('admin:account-a:1', first);
    await firstStarted.promise;
    const secondRequest = coordinator.run('admin:account-b:2', second);

    await expect(secondRequest).resolves.toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);

    releaseFirst.resolve(true);
    await expect(firstRequest).resolves.toBe(true);
  });

  it('runs a pending latest pass after a rejected attempt', async () => {
    const coordinator = createCloudStatePushCoordinator();
    const started = deferred<void>();
    const release = deferred<void>();
    const rejected = vi.fn(async () => {
      started.resolve();
      await release.promise;
      throw new Error('temporary failure');
    });
    const retry = vi.fn(async () => true);

    const request = coordinator.run('admin:account:1', rejected);
    await started.promise;
    coordinator.run('admin:account:1', retry);
    release.resolve();

    await expect(request).resolves.toBe(true);
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
