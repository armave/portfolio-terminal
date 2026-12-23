import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  areAllOpenAppClientsSafeToReload,
  isPageRefreshNavigation,
  PWA_UPDATE_CLIENT_READINESS_QUERY,
  PWA_UPDATE_CLIENT_READINESS_RESULT
} from './pwaRefreshUpdate';

class FakePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  peer: FakePort | null = null;
  closed = false;

  postMessage(data: unknown): void {
    this.peer?.onmessage?.({ data } as MessageEvent<unknown>);
  }

  close(): void {
    this.closed = true;
  }
}

class FakeMessageChannel {
  port1 = new FakePort();
  port2 = new FakePort();

  constructor() {
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('PWA safe multi-tab update coordination', () => {
  it('recognizes browser refresh navigation without treating ordinary launches as refreshes', () => {
    expect(isPageRefreshNavigation('reload')).toBe(true);
    expect(isPageRefreshNavigation('navigate')).toBe(false);
    expect(isPageRefreshNavigation(undefined)).toBe(false);
  });

  it('accepts coordinated reload when every other open app client is safe', async () => {
    vi.stubGlobal('MessageChannel', FakeMessageChannel);
    const worker = {
      postMessage: vi.fn((_message: unknown, ports: Transferable[]) => {
        (ports[0] as unknown as FakePort).postMessage({
          type: PWA_UPDATE_CLIENT_READINESS_RESULT,
          safeToReload: true,
          clientCount: 3
        });
      })
    };

    await expect(areAllOpenAppClientsSafeToReload(worker)).resolves.toBe(true);
    expect(worker.postMessage).toHaveBeenCalledWith(
      { type: PWA_UPDATE_CLIENT_READINESS_QUERY },
      expect.any(Array)
    );
  });

  it('keeps the update staged when any other open app client is busy', async () => {
    vi.stubGlobal('MessageChannel', FakeMessageChannel);
    const worker = {
      postMessage: vi.fn((_message: unknown, ports: Transferable[]) => {
        (ports[0] as unknown as FakePort).postMessage({
          type: PWA_UPDATE_CLIENT_READINESS_RESULT,
          safeToReload: false,
          clientCount: 2
        });
      })
    };

    await expect(areAllOpenAppClientsSafeToReload(worker)).resolves.toBe(false);
  });

  it('fails closed on malformed, empty-client, or missing responses', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MessageChannel', FakeMessageChannel);
    const malformedWorker = {
      postMessage: vi.fn((_message: unknown, ports: Transferable[]) => {
        (ports[0] as unknown as FakePort).postMessage({
          type: PWA_UPDATE_CLIENT_READINESS_RESULT,
          safeToReload: true,
          clientCount: 0
        });
      })
    };
    const malformed = areAllOpenAppClientsSafeToReload(malformedWorker, 100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(malformed).resolves.toBe(false);

    const silentWorker = { postMessage: vi.fn() };
    const silent = areAllOpenAppClientsSafeToReload(silentWorker, 100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(silent).resolves.toBe(false);
  });

  it('fails closed when the message cannot be sent or MessageChannel is unavailable', async () => {
    vi.stubGlobal('MessageChannel', FakeMessageChannel);
    const worker = { postMessage: vi.fn(() => { throw new Error('worker unavailable'); }) };
    await expect(areAllOpenAppClientsSafeToReload(worker)).resolves.toBe(false);

    vi.stubGlobal('MessageChannel', undefined);
    await expect(areAllOpenAppClientsSafeToReload(worker)).resolves.toBe(false);
  });
});
