import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFreedomQuoteStreamRuntime,
  type FreedomQuoteSocketLike
} from './freedomQuoteStreamRuntime';

class FakeSocket implements FreedomQuoteSocketLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  deferCloseEvent = false;
  private listeners = new Map<string, Array<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    const current = this.listeners.get(type) || [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.closed = true;
    this.readyState = 3;
    if (!this.deferCloseEvent) this.dispatchClose(code, reason);
  }

  dispatchClose(code = 1000, reason = ''): void {
    this.emit('close', { code, reason });
  }

  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }

  receive(data: unknown): void {
    this.emit('message', { data: JSON.stringify(data) });
  }

  private emit(type: string, event: any): void {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

describe('Freedom persistent quote stream runtime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('pauses ticket reconnects for a provider login lockout and resumes after Retry-After', async () => {
    const sockets: FakeSocket[] = [];
    const blockedError = Object.assign(new Error('TradeNet login is blocked by the provider.'), {
      status: 423,
      headers: new Headers({ 'Retry-After': String(9 * 60 * 60) })
    });
    const createTicket = vi.fn()
      .mockRejectedValueOnce(blockedError)
      .mockResolvedValueOnce({ ticket: 'h'.repeat(64) });
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn(),
      onStatus
    });

    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(false);
    expect(onStatus).toHaveBeenCalledWith('blocked', expect.stringContaining('password recovery'));
    expect(sockets).toHaveLength(0);
    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(true);
    expect(createTicket).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(9 * 60 * 60 * 1000);
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    expect(runtime.isConnected()).toBe(true);
    runtime.stop();
  });

  it('does not reconnect or request more tickets after a durable Cloudflare edge denial', async () => {
    const sockets: FakeSocket[] = [];
    const edgeDeniedError = Object.assign(new Error('TradeNet access is forbidden.'), {
      status: 403,
      code: 'access_forbidden',
      diagnostics: { phase: 'login_edge_denied_cooldown' },
      headers: new Headers()
    });
    const createTicket = vi.fn().mockRejectedValue(edgeDeniedError);
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn(),
      onStatus
    });

    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(false);
    expect(onStatus).toHaveBeenCalledWith('blocked', expect.stringContaining('Cloudflare edge'));
    await vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1000);
    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(true);

    expect(createTicket).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(0);
    runtime.stop();
  });

  it('stops quote ticket retries after an API-key WebSocket edge-denial preflight', async () => {
    const sockets: FakeSocket[] = [];
    const edgeDeniedError = Object.assign(new Error('TradeNet access is forbidden.'), {
      status: 403,
      code: 'access_forbidden',
      diagnostics: { phase: 'api_key_websocket_edge_denied_cooldown' },
      headers: new Headers()
    });
    const createTicket = vi.fn().mockRejectedValue(edgeDeniedError);
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn(),
      onStatus
    });

    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(false);
    expect(onStatus).toHaveBeenCalledWith('blocked', expect.stringContaining('API-key WebSocket authentication'));
    await vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1000);
    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(true);

    expect(createTicket).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(0);
    runtime.stop();
  });

  it('uses a 20-second quote heartbeat cadence', async () => {
    const socket = new FakeSocket();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket: async () => ({ ticket: 'q'.repeat(64) }),
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      onQuote: vi.fn()
    });
    const started = runtime.start(['AAPL'], 'guest:guest-cadence');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready' });
    await expect(started).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(socket.sent).not.toContain('ping');
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.sent).toContain('ping');
    expect(runtime.isConnected()).toBe(true);
    runtime.stop();
  });

  it('keeps a quiet quote socket healthy while heartbeat pongs continue', async () => {
    const socket = new FakeSocket();
    const createTicket = vi.fn(async () => ({ ticket: 'i'.repeat(64) }));
    const onQuote = vi.fn();
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      onQuote,
      onStatus
    });
    const started = runtime.start(['AAPL'], 'guest:guest-quiet');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready' });
    await expect(started).resolves.toBe(true);

    for (let index = 0; index < 4; index += 1) {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(socket.sent).toContain('ping');
      socket.receive({ type: 'pong' });
    }

    expect(onQuote).not.toHaveBeenCalled();
    expect(runtime.isConnected()).toBe(true);
    expect(createTicket).toHaveBeenCalledTimes(1);
    expect(onStatus).not.toHaveBeenCalledWith('reconnecting', expect.anything());
    runtime.stop();
  });

  it('attempts the initial quote handshake and pauses retries after a closed-session socket failure', async () => {
    let paused = true;
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async () => ({ ticket: 'j'.repeat(64) }));
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      getMarketPause: () => ({ paused, retryAt: Date.now() + 60_000 }),
      onQuote: vi.fn(),
      onStatus
    });

    const initial = runtime.start(['AAPL'], 'guest:guest-market-closed');
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await expect(initial).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);

    sockets[0].close(1012, 'market feed closed');
    expect(onStatus).toHaveBeenCalledWith('paused_market_closed', undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(createTicket).toHaveBeenCalledTimes(1);

    paused = false;
    const resumed = runtime.start(['AAPL'], 'guest:guest-market-closed');
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    await expect(resumed).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);
    runtime.stop();
  });

  it('pauses upstream reconnect after a socket closes during confirmed market closure', async () => {
    let paused = false;
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async () => ({ ticket: 'k'.repeat(64) }));
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      getMarketPause: () => ({ paused, retryAt: Date.now() + 60_000 }),
      onQuote: vi.fn(),
      onStatus
    });

    const initial = runtime.start(['AAPL'], 'admin:market-close');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await initial;

    paused = true;
    sockets[0].close(1012, 'market feed closed');
    expect(onStatus).toHaveBeenCalledWith('paused_market_closed', undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(createTicket).toHaveBeenCalledTimes(1);

    paused = false;
    const resumed = runtime.start(['AAPL'], 'admin:market-close');
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    await expect(resumed).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);
    runtime.stop();
  });

  it('does not retry a login lockout when TradeNet supplies no Retry-After', async () => {
    const sockets: FakeSocket[] = [];
    const blockedError = Object.assign(new Error('TradeNet login is blocked by the provider.'), {
      status: 423,
      headers: new Headers()
    });
    const createTicket = vi.fn().mockRejectedValue(blockedError);
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn(),
      onStatus
    });

    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1000);
    await expect(runtime.start(['GOOGL'], 'admin:account-1')).resolves.toBe(true);

    expect(createTicket).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
    expect(onStatus).toHaveBeenCalledWith('blocked', expect.any(String));
    runtime.stop();
  });

  it('does not treat non-broker 429 ticket capacity errors as TradeNet login lockouts', async () => {
    const createTicket = vi.fn().mockRejectedValueOnce(Object.assign(
      new Error('The maximum number of live Market Depth sessions is already open.'),
      { status: 429, headers: new Headers({ 'Retry-After': '30' }) }
    ));
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => new FakeSocket(),
      onQuote: vi.fn(),
      onStatus
    });

    await expect(runtime.start(['GOOGL'], 'admin:account-1')).rejects.toThrow('maximum number');
    await vi.advanceTimersByTimeAsync(999);
    expect(createTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(onStatus).not.toHaveBeenCalledWith('blocked', expect.anything());
    runtime.stop();
  });

  it('establishes one persistent socket and forwards subsequent quote changes with the account scope', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async () => ({ ticket: 'a'.repeat(64) }));
    const onQuote = vi.fn();
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?action=freedom-quote-socket&ticket=${ticket}`,
      createSocket: vi.fn(() => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      }),
      onQuote,
      onStatus
    });

    const start = runtime.start(['aapl', 'MSFT', 'AAPL'], 'admin:account-1');
    await Promise.resolve();
    expect(createTicket).toHaveBeenCalledWith(['AAPL', 'MSFT']);
    expect(sockets).toHaveLength(1);

    sockets[0].open();
    sockets[0].receive({ type: 'ready', symbols: ['AAPL.US', 'MSFT.US'] });
    await expect(start).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);
    expect(onStatus).toHaveBeenCalledWith('connected', undefined);

    sockets[0].receive({
      type: 'quote',
      symbol: 'AAPL.US',
      data: { c: 'AAPL.US', ltp: 212.5, pp: 210, chg: 2.5 },
      receivedAt: 1_800_000_000_000
    });
    sockets[0].receive({
      type: 'quote',
      symbol: 'AAPL.US',
      data: { c: 'AAPL.US', ltp: 213, pp: 210, chg: 3 },
      receivedAt: 1_800_000_001_000
    });

    expect(onQuote).toHaveBeenCalledTimes(2);
    expect(onQuote).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'quote',
      symbol: 'AAPL.US',
      data: expect.objectContaining({ ltp: 213 })
    }), 'admin:account-1');

    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets[0].sent).toContain('ping');
    sockets[0].receive({ type: 'pong' });
    expect(runtime.isConnected()).toBe(true);
  });

  it('forwards each quote from a batched server frame', async () => {
    const socket = new FakeSocket();
    const onQuote = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket: async () => ({ ticket: 'v'.repeat(64) }),
      buildSocketUrl: ticket => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => socket,
      onQuote
    });

    const start = runtime.start(['AAPL', 'MSFT'], 'admin:account-1');
    await Promise.resolve();
    socket.open();
    socket.receive({ type: 'ready', symbols: ['AAPL.US', 'MSFT.US'] });
    await expect(start).resolves.toBe(true);
    socket.receive({
      type: 'batch',
      messages: [
        { type: 'quote', symbol: 'AAPL.US', data: { ltp: 212 }, receivedAt: 1_800_000_000_001 },
        { type: 'quote', symbol: 'MSFT.US', data: { ltp: 413 }, receivedAt: 1_800_000_000_002 }
      ]
    });

    expect(onQuote).toHaveBeenCalledTimes(2);
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      symbol: 'AAPL.US', data: { ltp: 212 }, receivedAt: 1_800_000_000_001
    }), 'admin:account-1');
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      symbol: 'MSFT.US', data: { ltp: 413 }, receivedAt: 1_800_000_000_002
    }), 'admin:account-1');
    runtime.stop();
  });

  it('reconnects with a fresh ticket when the quote heartbeat pong is lost', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn()
      .mockResolvedValueOnce({ ticket: 'p'.repeat(64) })
      .mockResolvedValueOnce({ ticket: 'q'.repeat(64) });
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn(),
      onStatus
    });

    const start = runtime.start(['GOOGL'], 'guest:guest-1');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await expect(start).resolves.toBe(true);

    // The 50-second pong timeout is evaluated on each 20-second heartbeat tick.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(1_000); // reconnect is intentionally delayed after timeout

    expect(sockets[0].closed).toBe(true);
    expect(onStatus).toHaveBeenCalledWith(
      'disconnected',
      'The live TradeNet quote stream heartbeat timed out.'
    );
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    expect(runtime.isConnected()).toBe(true);
    runtime.stop();
  });

  it('keeps one browser socket while the upstream recovers and accepts the connected status', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async () => ({ ticket: 'd'.repeat(64) }));
    const onStatus = vi.fn();
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn(),
      onStatus
    });

    const start = runtime.start(['GOOGL'], 'guest:guest-3');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await start;
    expect(runtime.isConnected()).toBe(true);

    sockets[0].receive({ type: 'status', status: 'reconnecting' });
    expect(runtime.isConnected()).toBe(false);
    expect(runtime.isSocketOpen()).toBe(true);
    expect(runtime.isSubscribed('GOOGL')).toBe(true);
    expect(runtime.isSubscribed('AAPL')).toBe(false);
    expect(runtime.isForSession('guest:guest-3')).toBe(true);
    expect(runtime.isForSession('guest:other')).toBe(false);
    await expect(runtime.start(['GOOGL'], 'guest:guest-3')).resolves.toBe(true);
    expect(createTicket).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);

    sockets[0].receive({ type: 'status', status: 'connected' });
    expect(runtime.isConnected()).toBe(true);
    expect(onStatus).toHaveBeenCalledWith('connected', undefined);
    expect(createTicket).toHaveBeenCalledTimes(1);
  });

  it('reconnects with a fresh one-use ticket when the server closes the socket', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn()
      .mockResolvedValueOnce({ ticket: 'a'.repeat(64) })
      .mockResolvedValueOnce({ ticket: 'b'.repeat(64) });
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn()
    });

    const firstStart = runtime.start(['GOOGL'], 'guest:guest-1');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await expect(firstStart).resolves.toBe(true);

    sockets[0].close(1012, 'upstream rotated');
    expect(runtime.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);

    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    await Promise.resolve();
    expect(runtime.isConnected()).toBe(true);
  });

  it('closes an errored quote socket and reconnects with a fresh ticket', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn()
      .mockResolvedValueOnce({ ticket: 'e'.repeat(64) })
      .mockResolvedValueOnce({ ticket: 'f'.repeat(64) });
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn()
    });

    const initial = runtime.start(['GOOGL'], 'guest:guest-4');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await initial;

    sockets[0].receive({ type: 'error', message: 'Upstream quote subscription failed.' });
    expect(sockets[0].closed).toBe(true);
    expect(runtime.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createTicket).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    expect(runtime.isConnected()).toBe(true);
    runtime.stop();
  });

  it('replaces the subscription when the account or ticker set changes', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async () => ({ ticket: String(createTicket.mock.calls.length).padStart(64, '0') }));
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn()
    });

    const first = runtime.start(['AAPL'], 'admin:account-1');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await first;

    // The old socket's close event can arrive after the new socket is live.
    sockets[0].deferCloseEvent = true;
    const second = runtime.start(['AAPL', 'MSFT'], 'guest:guest-2');
    await Promise.resolve();
    expect(sockets[0].closed).toBe(true);
    expect(createTicket).toHaveBeenCalledTimes(2);
    sockets[1].open();
    sockets[1].receive({ type: 'ready' });
    await expect(second).resolves.toBe(true);
    expect(runtime.isConnected()).toBe(true);

    sockets[0].dispatchClose(1000, 'late close from retired socket');
    expect(runtime.isConnected()).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets[1].sent).toContain('ping');
    runtime.stop();
  });

  it('stops heartbeat and reconnect attempts when stopped', async () => {
    const sockets: FakeSocket[] = [];
    const createTicket = vi.fn(async () => ({ ticket: 'c'.repeat(64) }));
    const runtime = createFreedomQuoteStreamRuntime({
      createTicket,
      buildSocketUrl: (ticket) => `wss://worker.test/?ticket=${ticket}`,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onQuote: vi.fn()
    });

    const start = runtime.start(['GOOGL'], 'admin:account-1');
    await Promise.resolve();
    sockets[0].open();
    sockets[0].receive({ type: 'ready' });
    await start;

    runtime.stop();
    expect(sockets[0].closed).toBe(true);
    expect(runtime.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(createTicket).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
  });
});
