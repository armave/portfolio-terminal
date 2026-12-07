import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFreedomMarketDepthStreamRuntime,
  type FreedomMarketDepthSocketLike
} from './freedomMarketDepthStreamRuntime';

class FakeSocket implements FreedomMarketDepthSocketLike {
  readyState = 0;
  sent: string[] = [];
  closeCalls: Array<[number | undefined, string | undefined]> = [];
  private listeners = new Map<string, Array<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push([code, reason]);
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  receive(message: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(message) });
  }

  remoteClose(code: number, reason = ''): void {
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

describe('modal-scoped TradeNet Market Depth stream runtime', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('opens a ticketed socket, forwards live book updates, and closes on stop', async () => {
    const socket = new FakeSocket();
    const onDepth = vi.fn();
    const onStatus = vi.fn();
    const createTicket = vi.fn(async (ticker: string) => ({
      ticket: 'a'.repeat(64),
      symbol: `${ticker}.US`
    }));
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: vi.fn(() => socket),
      onDepth,
      onStatus
    });

    const connecting = runtime.start('GOOGL', 'admin:account-1');
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledWith('GOOGL');
    socket.open();
    socket.receive({ type: 'ready', symbol: 'GOOGL.US' });
    await expect(connecting).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);

    const data = {
      symbol: 'GOOGL.US',
      bids: [{ position: 0, price: 287.72, quantity: 10 }],
      asks: [{ position: 0, price: 287.79, quantity: 20 }]
    };
    socket.receive({ type: 'depth', symbol: 'GOOGL.US', data, updatedAt: 123 });
    expect(onDepth).toHaveBeenCalledWith('GOOGL.US', data, 123, 'admin:account-1');

    const latest = {
      symbol: 'GOOGL.US',
      bids: [{ position: 0, price: 287.73, quantity: 15 }],
      asks: [{ position: 0, price: 287.80, quantity: 25 }]
    };
    socket.receive({
      type: 'batch',
      messages: [
        { type: 'depth', symbol: 'GOOGL.US', data, updatedAt: 124 },
        { type: 'depth', symbol: 'GOOGL.US', data: latest, updatedAt: 125 }
      ]
    });
    expect(onDepth).toHaveBeenCalledTimes(3);
    expect(onDepth).toHaveBeenLastCalledWith('GOOGL.US', latest, 125, 'admin:account-1');

    runtime.stop();
    expect(socket.closeCalls).toContainEqual([1000, 'Market Depth modal closed']);
    expect(runtime.isConnected()).toBe(false);
  });

  it('fails an otherwise healthy socket when the first depth book never arrives', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 'a'.repeat(64), symbol: 'AAPL.US' }),
      buildSocketUrl: ticket => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => socket,
      onDepth: vi.fn(),
      onStatus,
      firstDepthTimeoutMs: 1_000
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'AAPL.US' });
    await expect(connecting).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(runtime.isConnected()).toBe(false);
    expect(onStatus).toHaveBeenLastCalledWith('error', 'No live Market Depth data is available.');
    expect(socket.closeCalls).toContainEqual([4000, 'Market Depth first-depth timeout']);
  });

  it('cancels the first-depth timeout as soon as a valid book arrives', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const onDepth = vi.fn();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 'b'.repeat(64), symbol: 'AAPL.US' }),
      buildSocketUrl: ticket => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => socket,
      onDepth,
      onStatus,
      firstDepthTimeoutMs: 1_000
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'AAPL.US' });
    await expect(connecting).resolves.toBe(true);
    const data = { bids: [{ position: 0, price: 100, quantity: 5 }], asks: [] };
    socket.receive({ type: 'depth', symbol: 'AAPL.US', data, updatedAt: 123 });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(onDepth).toHaveBeenCalledWith('AAPL.US', data, 123, 'admin:account-1');
    expect(onStatus).not.toHaveBeenCalledWith('error', 'No live Market Depth data is available.');
    expect(socket.closeCalls).toEqual([]);
    runtime.stop();
  });

  it('rejects depth updates without a valid timestamp rather than substituting the browser clock', async () => {
    const socket = new FakeSocket();
    const onDepth = vi.fn();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 'd'.repeat(64), symbol: 'AAPL.US' }),
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      onDepth,
      onStatus
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'AAPL.US' });
    await expect(connecting).resolves.toBe(true);
    socket.receive({ type: 'depth', symbol: 'AAPL.US', data: { bids: [], asks: [] } });

    expect(onDepth).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenCalledWith('error', expect.stringContaining('valid update timestamp'));
    expect(socket.closeCalls).toContainEqual([1008, 'Invalid Market Depth timestamp']);
  });

  it('preserves the Worker error frame when the following socket close event has no reason', async () => {
    const socket = new FakeSocket();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 'e'.repeat(64), symbol: 'GOOGL.US' }),
      buildSocketUrl: ticket => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => socket,
      onDepth: vi.fn(),
      onStatus
    });

    const connecting = runtime.start('GOOGL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'GOOGL.US' });
    await expect(connecting).resolves.toBe(true);

    const message = 'TradeNet Market Depth deletion referenced a missing book position.';
    socket.receive({ type: 'error', message });

    expect(onStatus).toHaveBeenLastCalledWith('error', message);
    expect(socket.closeCalls).toContainEqual([1011, 'Market Depth stream error']);
    expect(runtime.isConnected()).toBe(false);
  });

  it('starts automatic recovery after an unexplained abnormal WebSocket close', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 'f'.repeat(64), symbol: 'GOOGL.US' }),
      buildSocketUrl: ticket => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => socket,
      onDepth: vi.fn(),
      onStatus
    });

    const connecting = runtime.start('GOOGL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'GOOGL.US' });
    await expect(connecting).resolves.toBe(true);

    socket.remoteClose(1006, 'upstream closed');
    expect(onStatus).toHaveBeenLastCalledWith(
      'connecting',
      'Connection interrupted. Reconnecting to the live Market Depth stream…'
    );
  });

  it('does not open a stale socket after the modal closes while requesting a ticket', async () => {
    let resolveTicket: ((value: { ticket: string; symbol: string }) => void) | undefined;
    const createTicket = vi.fn(() => new Promise<{ ticket: string; symbol: string }>((resolve) => {
      resolveTicket = resolve;
    }));
    const createSocket = vi.fn(() => new FakeSocket());
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket,
      onDepth: vi.fn()
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    runtime.stop();
    resolveTicket?.({ ticket: 'b'.repeat(64), symbol: 'AAPL.US' });

    await expect(connecting).resolves.toBe(false);
    expect(createSocket).not.toHaveBeenCalled();
  });

  it('clears the stale book on a resync frame and returns to live after a replacement snapshot', async () => {
    const socket = new FakeSocket();
    const onDepth = vi.fn();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 'r'.repeat(64), symbol: 'AAPL.US' }),
      buildSocketUrl: ticket => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => socket,
      onDepth,
      onStatus
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'AAPL.US' });
    await expect(connecting).resolves.toBe(true);

    const initial = { bids: [{ position: 1, price: 100, quantity: 4 }], asks: [{ position: 0, price: 101, quantity: 3 }] };
    socket.receive({ type: 'depth', symbol: 'AAPL.US', data: initial, updatedAt: 123 });
    expect(onDepth).toHaveBeenCalledTimes(1);
    expect(runtime.isConnected()).toBe(true);

    socket.receive({ type: 'resyncing', symbol: 'AAPL.US', attempt: 1, maxAttempts: 3 });
    expect(onStatus).toHaveBeenLastCalledWith('connecting', undefined);
    expect(runtime.isConnected()).toBe(false);
    expect(onDepth).toHaveBeenCalledTimes(1);

    const replacement = { bids: [{ position: 1, price: 100.5, quantity: 5 }], asks: [{ position: 0, price: 101.5, quantity: 6 }] };
    socket.receive({ type: 'depth', symbol: 'AAPL.US', data: replacement, updatedAt: 456 });
    expect(onStatus).toHaveBeenLastCalledWith('connected', undefined);
    expect(onDepth).toHaveBeenLastCalledWith('AAPL.US', replacement, 456, 'admin:account-1');
    expect(runtime.isConnected()).toBe(true);

    runtime.stop();
  });

  it('fails recovery when a replacement snapshot does not arrive within the depth timeout', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 's'.repeat(64), symbol: 'AAPL.US' }),
      buildSocketUrl: ticket => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => socket,
      onDepth: vi.fn(),
      onStatus,
      firstDepthTimeoutMs: 1_000
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'AAPL.US' });
    await expect(connecting).resolves.toBe(true);
    socket.receive({
      type: 'depth',
      symbol: 'AAPL.US',
      data: { bids: [{ position: 1, price: 100, quantity: 2 }], asks: [{ position: 0, price: 101, quantity: 3 }] },
      updatedAt: 123
    });
    socket.receive({ type: 'resyncing', symbol: 'AAPL.US', attempt: 1, maxAttempts: 3 });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(onStatus).toHaveBeenLastCalledWith('error', 'No live Market Depth data is available.');
    expect(socket.closeCalls).toContainEqual([4000, 'Market Depth resynchronization timeout']);
    expect(runtime.isConnected()).toBe(false);
  });

  it('rejects an unexpected ticker from the Worker before reporting a connection', async () => {
    const socket = new FakeSocket();
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket: async () => ({ ticket: 'c'.repeat(64), symbol: 'AAPL.US' }),
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      onDepth: vi.fn(),
      onStatus
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'MSFT.US' });

    await expect(connecting).resolves.toBe(false);
    expect(onStatus).toHaveBeenCalledWith('error', expect.stringContaining('unexpected ticker'));
    runtime.stop();
  });
  it('reconnects after an abnormal close with jitter and a fresh single-use ticket', async () => {
    vi.useFakeTimers();
    const firstSocket = new FakeSocket();
    const secondSocket = new FakeSocket();
    const socketUrls: string[] = [];
    const createSocket = vi.fn((url: string) => {
      socketUrls.push(url);
      return socketUrls.length === 1 ? firstSocket : secondSocket;
    });
    let ticketNumber = 0;
    const createTicket = vi.fn(async (ticker: string) => {
      ticketNumber += 1;
      return {
        ticket: `${'a'.repeat(63)}${ticketNumber}`,
        symbol: `${ticker}.US`
      };
    });
    const onStatus = vi.fn();
    const onDepth = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket,
      onDepth,
      onStatus,
      random: () => 0.5
    });

    const connecting = runtime.start('GOOGL', 'admin:account-1');
    await Promise.resolve();
    firstSocket.open();
    firstSocket.receive({ type: 'ready', symbol: 'GOOGL.US' });
    await expect(connecting).resolves.toBe(true);

    firstSocket.remoteClose(1006);
    expect(onStatus).toHaveBeenLastCalledWith(
      'connecting',
      'Connection interrupted. Reconnecting to the live Market Depth stream…'
    );

    // First retry uses 50% jitter of the 1s initial backoff.
    await vi.advanceTimersByTimeAsync(500);
    await Promise.resolve();

    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(createSocket).toHaveBeenCalledTimes(2);
    expect(socketUrls[1]).toContain(`ticket=${'a'.repeat(63)}2`);
    secondSocket.open();
    secondSocket.receive({ type: 'ready', symbol: 'GOOGL.US' });
    const data = { bids: [{ position: 0, price: 287.72, quantity: 10 }], asks: [] };
    secondSocket.receive({ type: 'depth', symbol: 'GOOGL.US', data, updatedAt: 456 });

    expect(onDepth).toHaveBeenCalledWith('GOOGL.US', data, 456, 'admin:account-1');
    expect(runtime.isConnected()).toBe(true);
    runtime.stop();
  });

  it('stops retrying after the configured abnormal-close retry budget', async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const createSocket = vi.fn(() => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    });
    const createTicket = vi.fn(async (ticker: string) => ({
      ticket: 'b'.repeat(64),
      symbol: `${ticker}.US`
    }));
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket,
      onDepth: vi.fn(),
      onStatus,
      random: () => 0,
      maxAbnormalReconnectAttempts: 2
    });

    const connecting = runtime.start('GOOGL', 'admin:account-1');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready', symbol: 'GOOGL.US' });
    await expect(connecting).resolves.toBe(true);

    for (let attempt = 0; attempt <= 2; attempt += 1) {
      sockets[attempt].remoteClose(1006);
      if (attempt < 2) {
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
        expect(sockets).toHaveLength(attempt + 2);
        sockets[attempt + 1].open();
        sockets[attempt + 1].receive({ type: 'ready', symbol: 'GOOGL.US' });
      }
    }

    expect(createTicket).toHaveBeenCalledTimes(3);
    expect(createSocket).toHaveBeenCalledTimes(3);
    expect(onStatus).toHaveBeenLastCalledWith(
      'error',
      'TradeNet Market Depth stream closed (WebSocket close code 1006).'
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(createTicket).toHaveBeenCalledTimes(3);
    runtime.stop();
  });

  it('cancels a pending abnormal-close retry when the modal stops the runtime', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const createTicket = vi.fn(async () => ({ ticket: 'c'.repeat(64), symbol: 'AAPL.US' }));
    const createSocket = vi.fn(() => socket);
    const onStatus = vi.fn();
    const runtime = createFreedomMarketDepthStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket,
      onDepth: vi.fn(),
      onStatus,
      random: () => 0.5
    });

    const connecting = runtime.start('AAPL', 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbol: 'AAPL.US' });
    await expect(connecting).resolves.toBe(true);
    socket.remoteClose(1006);

    runtime.stop();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(createTicket).toHaveBeenCalledTimes(1);
    expect(createSocket).toHaveBeenCalledTimes(1);
    expect(runtime.isConnected()).toBe(false);
  });

});
