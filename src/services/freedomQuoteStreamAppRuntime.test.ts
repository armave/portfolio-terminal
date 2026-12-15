import { describe, expect, it, vi } from 'vitest';
import { createFreedomQuoteStreamAppRuntime } from './freedomQuoteStreamAppRuntime';
import type { FreedomQuoteSocketLike } from './freedomQuoteStreamRuntime';
import type { FrameSchedule } from '../utils/coalescedFrameCallback';

class FakeSocket implements FreedomQuoteSocketLike {
  readyState = 0;
  private listeners = new Map<string, Array<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
    this.emit('close', {});
  }

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  receive(value: unknown): void {
    this.emit('message', { data: JSON.stringify(value) });
  }

  private emit(type: string, event: any): void {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

function createScheduledFrameQueue() {
  const frames: Array<{ callback: () => void; cancelled: boolean }> = [];
  const schedule: FrameSchedule = (callback) => {
    const frame = { callback, cancelled: false };
    frames.push(frame);
    return () => { frame.cancelled = true; };
  };
  return { frames, schedule };
}

describe('Freedom quote stream app adapter', () => {
  it('applies every accepted q update immediately and coalesces derived renders by frame', async () => {
    const recordQuote = vi.fn().mockReturnValue(true);
    const renderAfterUpdate = vi.fn();
    const socket = new FakeSocket();
    const frameQueue = createScheduledFrameQueue();
    let currentSessionKey = 'admin:account-1';
    let requestSequence = 122;
    const runtime = createFreedomQuoteStreamAppRuntime({
      createTicket: vi.fn(async () => ({ ticket: 'a'.repeat(64) })),
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      getCurrentSessionKey: () => currentSessionKey,
      nextRequestSequence: () => ++requestSequence,
      resolveDailyBaseline: async quote => ({
        ...quote,
        previousClose: 279.84,
        change: quote.price - 279.84,
        changePercent: ((quote.price - 279.84) / 279.84) * 100
      }),
      recordQuote,
      renderAfterUpdate,
      scheduleRenderFrame: frameQueue.schedule
    });

    const start = runtime.start(['GOOGL'], 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready' });
    await expect(start).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);
    const localClock = vi.spyOn(Date, 'now').mockReturnValue(1_799_999_999_000);

    socket.receive({
      type: 'quote',
      symbol: 'GOOGL.US',
      data: {
        c: 'GOOGL.US',
        ltp: 280.55,
        pp: 279.84,
        chg: 0.71,
        pcp: 0.25,
        bbp: 280.51,
        bap: 280.6,
        vol: 123456,
        vlt: 987654321,
        x_curr: 'USD',
        ltt: '2026-11-03T10:00:00',
        UTCOffset: -300,
        owner_login: 'must-not-forward'
      },
      receivedAt: 1_800_000_000_000
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(recordQuote).toHaveBeenCalledTimes(2);
    expect(recordQuote).toHaveBeenCalledWith(
      'GOOGL', 280.55, 'Freedom TradeNet', 1_799_999_999_000,
      expect.objectContaining({
        transport: 'websocket', price: 280.55,
        dailyMoveBaselineVerified: false,
        currency: 'USD', freshness: 'unknown', requestSequence: 123
      }),
      1_800_000_000_000
    );
    expect(recordQuote.mock.calls[0][4]).not.toHaveProperty('previousClose');

    await Promise.resolve();
    expect(recordQuote).toHaveBeenCalledTimes(2);
    expect(recordQuote.mock.calls[1][4]).toMatchObject({
      previousClose: 279.84, changePercent: expect.any(Number),
      dailyMoveBaselineVerified: true
    });
    expect(recordQuote.mock.calls[1][4].change).toBeCloseTo(0.71, 8);
    expect(renderAfterUpdate).not.toHaveBeenCalled();
    expect(frameQueue.frames).toHaveLength(1);
    frameQueue.frames.shift()?.callback();
    expect(renderAfterUpdate).toHaveBeenCalledTimes(1);

    // A second q event updates the canonical quote immediately, but reuses
    // the already queued render until the browser reaches the next frame.
    localClock.mockReturnValue(1_800_000_000_500);
    socket.receive({
      type: 'quote',
      symbol: 'GOOGL.US',
      data: {
        c: 'GOOGL.US',
        ltp: 281.25,
        pp: 279.84,
        chg: 1.41,
        pcp: 0.50,
        bbp: 281.2,
        bap: 281.3,
        vol: 123999,
        ltt: '2026-11-03T09:59:00',
        UTCOffset: -300
      },
      receivedAt: 1_800_000_001_000
    });

    await Promise.resolve();
    expect(recordQuote).toHaveBeenCalledTimes(4);
    expect(recordQuote.mock.calls[2][4]).toMatchObject({
      price: 281.25, dailyMoveBaselineVerified: false, requestSequence: 124
    });
    expect(recordQuote.mock.calls[3][4]).toMatchObject({
      price: 281.25, dailyMoveBaselineVerified: true, requestSequence: 124
    });
    expect(recordQuote).toHaveBeenNthCalledWith(
      4,
      'GOOGL', 281.25, 'Freedom TradeNet', 1_800_000_000_500,
      expect.objectContaining({
        transport: 'websocket', requestStartedAt: 1_800_000_001_000,
        price: 281.25, bid: 281.2, ask: 281.3, requestSequence: 124,
        dailyMoveBaselineVerified: true
      }),
      1_800_000_001_000
    );
    expect(renderAfterUpdate).toHaveBeenCalledTimes(1);
    expect(frameQueue.frames).toHaveLength(1);
    frameQueue.frames.shift()?.callback();
    expect(renderAfterUpdate).toHaveBeenCalledTimes(2);

    currentSessionKey = 'guest:guest-2';
    socket.receive({
      type: 'quote',
      symbol: 'GOOGL.US',
      data: { c: 'GOOGL.US', ltp: 281 },
      receivedAt: 1_800_000_001_000
    });
    expect(recordQuote).toHaveBeenCalledTimes(4);
    expect(renderAfterUpdate).toHaveBeenCalledTimes(2);

    localClock.mockRestore();
    runtime.stop();
  });

  it('splits larger portfolios into bounded ten-symbol quote sockets', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async (symbols: string[]) => ({
      ticket: String(createTicket.mock.calls.length + symbols.length).padStart(64, '0')
    }));
    const onStatus = vi.fn();
    const tickers = Array.from({ length: 12 }, (_, index) => `TICKER${String(index + 1).padStart(2, '0')}`);
    const runtime = createFreedomQuoteStreamAppRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      getCurrentSessionKey: () => 'admin:account-12',
      nextRequestSequence: () => 1,
      resolveDailyBaseline: async quote => quote,
      recordQuote: vi.fn().mockReturnValue(true),
      renderAfterUpdate: vi.fn(),
      onStatus
    });

    const start = runtime.start(tickers, 'admin:account-12');
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(createTicket.mock.calls.map(([symbols]) => symbols.length)).toEqual([10, 2]);
    expect(sockets).toHaveLength(2);

    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    expect(onStatus).not.toHaveBeenLastCalledWith('connected');
    expect(runtime.isConnected()).toBe(false);

    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    await expect(start).resolves.toBe(true);
    expect(onStatus).toHaveBeenLastCalledWith('connected');
    expect(runtime.isConnected()).toBe(true);
    expect(runtime.isSubscribed('TICKER12')).toBe(true);
    expect(runtime.isForSession('admin:account-12')).toBe(true);

    // A single socket dropping must not be hidden by another healthy socket.
    sockets[0].close();
    expect(onStatus).toHaveBeenLastCalledWith('reconnecting', undefined);
    expect(runtime.isConnected()).toBe(false);

    runtime.stop();
    expect(onStatus).toHaveBeenLastCalledWith('disconnected');
    expect(sockets.every((socket) => socket.readyState === 3)).toBe(true);
  });

  it('reconciles changed ticker sets within the same account session and reuses an unchanged socket', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async (tickers: string[]) => ({
      ticket: String(createTicket.mock.calls.length + tickers.length).padStart(64, '0')
    }));
    const runtime = createFreedomQuoteStreamAppRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      getCurrentSessionKey: () => 'admin:account-4',
      nextRequestSequence: () => 1,
      resolveDailyBaseline: async quote => quote,
      recordQuote: vi.fn().mockReturnValue(true),
      renderAfterUpdate: vi.fn()
    });

    const first = runtime.start(['AAPL'], 'admin:account-4');
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledWith(['AAPL']);
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await expect(first).resolves.toBe(true);

    // A normal scheduled pass may call start while the socket is healthy.
    // It must reuse the existing stream for an identical session/ticker set.
    await expect(runtime.start(['AAPL'], 'admin:account-4')).resolves.toBe(true);
    expect(createTicket).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].readyState).toBe(1);

    // Adding or removing an instrument must replace the subscription even
    // though the account session itself has not changed.
    const expanded = runtime.start(['AAPL', 'GOOGL'], 'admin:account-4');
    await Promise.resolve();
    expect(sockets[0].readyState).toBe(3);
    expect(createTicket).toHaveBeenNthCalledWith(2, ['AAPL', 'GOOGL']);
    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    await expect(expanded).resolves.toBe(true);
    expect(runtime.isSubscribed('GOOGL')).toBe(true);

    const contracted = runtime.start(['GOOGL'], 'admin:account-4');
    await Promise.resolve();
    expect(sockets[1].readyState).toBe(3);
    expect(createTicket).toHaveBeenNthCalledWith(3, ['GOOGL']);
    sockets[2].open();
    sockets[2].receive({ type: 'ready' });
    await expect(contracted).resolves.toBe(true);
    expect(runtime.isSubscribed('GOOGL')).toBe(true);
    expect(runtime.isSubscribed('AAPL')).toBe(false);

    runtime.stop();
  });

  it('does not render a quote rejected by the canonical portfolio store', async () => {
    const recordQuote = vi.fn().mockReturnValue(false);
    const renderAfterUpdate = vi.fn();
    const socket = new FakeSocket();
    const runtime = createFreedomQuoteStreamAppRuntime({
      createTicket: vi.fn(async () => ({ ticket: 'b'.repeat(64) })),
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      getCurrentSessionKey: () => 'guest:guest-1',
      nextRequestSequence: () => 456,
      resolveDailyBaseline: async quote => quote,
      recordQuote,
      renderAfterUpdate
    });

    const start = runtime.start(['AAPL'], 'guest:guest-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready' });
    await start;
    socket.receive({
      type: 'quote',
      symbol: 'AAPL.US',
      data: { c: 'AAPL.US', ltp: 210 },
      receivedAt: 1_800_000_000_000
    });

    await Promise.resolve();
    expect(recordQuote).toHaveBeenCalledTimes(1);
    expect(renderAfterUpdate).not.toHaveBeenCalled();
    runtime.stop();
  });

  it('cancels a queued derived render when the quote runtime stops', async () => {
    const recordQuote = vi.fn().mockReturnValue(true);
    const renderAfterUpdate = vi.fn();
    const socket = new FakeSocket();
    const frameQueue = createScheduledFrameQueue();
    const runtime = createFreedomQuoteStreamAppRuntime({
      createTicket: vi.fn(async () => ({ ticket: 'c'.repeat(64) })),
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      getCurrentSessionKey: () => 'admin:account-3',
      nextRequestSequence: () => 789,
      resolveDailyBaseline: async quote => quote,
      recordQuote,
      renderAfterUpdate,
      scheduleRenderFrame: frameQueue.schedule
    });

    const start = runtime.start(['MSFT'], 'admin:account-3');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready' });
    await start;
    socket.receive({
      type: 'quote',
      symbol: 'MSFT.US',
      data: { c: 'MSFT.US', ltp: 420 },
      receivedAt: 1_800_000_001_000
    });

    await Promise.resolve();
    expect(recordQuote).toHaveBeenCalledTimes(1);
    expect(frameQueue.frames).toHaveLength(1);
    const pendingFrame = frameQueue.frames[0];
    runtime.stop();
    expect(pendingFrame.cancelled).toBe(true);
    pendingFrame.callback();
    expect(renderAfterUpdate).not.toHaveBeenCalled();
  });

  it('ignores a historical baseline that resolves after a newer q tick', async () => {
    const recordQuote = vi.fn().mockReturnValue(true);
    const socket = new FakeSocket();
    const pendingBaselines: Array<() => void> = [];
    let requestSequence = 300;
    const runtime = createFreedomQuoteStreamAppRuntime({
      createTicket: vi.fn(async () => ({ ticket: 'd'.repeat(64) })),
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      getCurrentSessionKey: () => 'admin:account-race',
      nextRequestSequence: () => ++requestSequence,
      resolveDailyBaseline: quote => new Promise(resolve => {
        pendingBaselines.push(() => {
          const previousClose = quote.price === 100 ? 90 : 100;
          resolve({
            ...quote,
            previousClose,
            change: quote.price - previousClose,
            changePercent: ((quote.price - previousClose) / previousClose) * 100
          });
        });
      }),
      recordQuote,
      renderAfterUpdate: vi.fn()
    });

    const start = runtime.start(['AAPL'], 'admin:account-race');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready' });
    await expect(start).resolves.toBe(true);

    socket.receive({
      type: 'quote', symbol: 'AAPL.US',
      data: { c: 'AAPL.US', ltp: 100, pp: 90 },
      receivedAt: 1_800_000_000_000
    });
    socket.receive({
      type: 'quote', symbol: 'AAPL.US',
      data: { c: 'AAPL.US', ltp: 101, pp: 100 },
      receivedAt: 1_800_000_001_000
    });

    expect(recordQuote).toHaveBeenCalledTimes(2);
    pendingBaselines[0]();
    await Promise.resolve();
    expect(recordQuote).toHaveBeenCalledTimes(2);

    pendingBaselines[1]();
    await Promise.resolve();
    expect(recordQuote).toHaveBeenCalledTimes(3);
    expect(recordQuote.mock.calls[2][1]).toBe(101);
    expect(recordQuote.mock.calls[2][4]).toMatchObject({
      previousClose: 100,
      change: 1,
      dailyMoveBaselineVerified: true,
      requestSequence: 302
    });
    runtime.stop();
  });

});