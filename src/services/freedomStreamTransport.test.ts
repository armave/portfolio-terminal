import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFreedomStreamTransport,
  type FreedomStreamSocketEventMap,
  type FreedomStreamSocketLike
} from './freedomStreamTransport';

class FakeSocket implements FreedomStreamSocketLike {
  readyState = 0;
  sent: string[] = [];
  closeCalls: Array<[number | undefined, string | undefined]> = [];
  private readonly listeners = new Map<
    keyof FreedomStreamSocketEventMap,
    Array<(event: Event | MessageEvent | CloseEvent) => void>
  >();

  addEventListener<K extends keyof FreedomStreamSocketEventMap>(
    type: K,
    listener: (event: FreedomStreamSocketEventMap[K]) => void
  ): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener as (event: Event | MessageEvent | CloseEvent) => void);
    this.listeners.set(type, listeners);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push([code, reason]);
    this.readyState = 3;
    this.emit('close', new Event('close') as CloseEvent);
  }

  private emit(type: keyof FreedomStreamSocketEventMap, event: Event | MessageEvent | CloseEvent): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

describe('shared Freedom stream transport', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('acquires a fresh one-use ticket before constructing the socket', async () => {
    const socket = new FakeSocket();
    const acquireTicket = vi.fn(async () => ({ ticket: 'one-use-ticket' }));
    const transport = createFreedomStreamTransport<FakeSocket>({
      buildSocketUrl: (ticket) => 'wss://worker.test/?ticket=' + ticket,
      createSocket: vi.fn(() => socket)
    });

    const opened = await transport.openTicketedSocket(acquireTicket);

    expect(acquireTicket).toHaveBeenCalledTimes(1);
    expect(opened?.ticket.ticket).toBe('one-use-ticket');
    expect(opened?.socket).toBe(socket);
    transport.dispose();
    expect(socket.closeCalls).toEqual([[1000, 'Freedom stream disposed']]);
  });

  it('does not create a socket when the initiating session becomes stale during ticket acquisition', async () => {
    const createSocket = vi.fn(() => new FakeSocket());
    const transport = createFreedomStreamTransport<FakeSocket>({
      buildSocketUrl: (ticket) => 'wss://worker.test/?ticket=' + ticket,
      createSocket
    });

    const opened = await transport.openTicketedSocket(async () => ({ ticket: 'stale-ticket' }), () => false);

    expect(opened).toBeNull();
    expect(createSocket).not.toHaveBeenCalled();
  });

  it('sends heartbeats, detects a stale peer, and clears owned timers on disposal', async () => {
    const socket = new FakeSocket();
    const onStale = vi.fn();
    let clock = 1_000;
    const transport = createFreedomStreamTransport<FakeSocket>({
      buildSocketUrl: (ticket) => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => socket,
      now: () => clock
    });
    await transport.openTicketedSocket(async () => ({ ticket: 'heartbeat-ticket' }));
    socket.readyState = 1;

    transport.startHeartbeat(socket, { intervalMs: 20, staleAfterMs: 50, onStale });
    clock += 20;
    await vi.advanceTimersByTimeAsync(20);
    expect(socket.sent).toEqual(['ping']);
    transport.touchHeartbeat();
    expect(transport.hasFreshHeartbeat(50)).toBe(true);
    clock += 60;
    await vi.advanceTimersByTimeAsync(60);

    expect(onStale).toHaveBeenCalledWith(socket);
    expect(transport.hasFreshHeartbeat(50)).toBe(false);
    transport.scheduleTimeout(vi.fn(), 10_000);
    transport.scheduleReconnect(vi.fn(), 10_000);
    transport.dispose(1000, 'test cleanup');
    expect(socket.closeCalls).toContainEqual([1000, 'test cleanup']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases sockets without closing them and safely ignores absent or already-closing sockets', async () => {
    const releasedSocket = new FakeSocket();
    const closingSocket = new FakeSocket();
    const transport = createFreedomStreamTransport<FakeSocket>({
      buildSocketUrl: (ticket) => 'wss://worker.test/?ticket=' + ticket,
      createSocket: vi.fn()
        .mockReturnValueOnce(releasedSocket)
        .mockReturnValueOnce(closingSocket)
    });

    await transport.openTicketedSocket(async () => ({ ticket: 'released' }));
    transport.releaseSocket(releasedSocket);
    transport.dispose();
    expect(releasedSocket.closeCalls).toEqual([]);

    await transport.openTicketedSocket(async () => ({ ticket: 'closing' }));
    closingSocket.readyState = 2;
    transport.closeSocket(closingSocket);
    transport.closeSocket(null);
    expect(closingSocket.closeCalls).toEqual([]);
  });

  it('allows only one reconnect timer and clears it when a session is stopped', () => {
    const clearScheduledTimeout = vi.fn((handle: ReturnType<typeof setTimeout>) => clearTimeout(handle));
    const transport = createFreedomStreamTransport<FakeSocket>({
      buildSocketUrl: (ticket) => 'wss://worker.test/?ticket=' + ticket,
      createSocket: () => new FakeSocket(),
      clearScheduledTimeout
    });

    expect(transport.scheduleReconnect(vi.fn(), 500)).toBe(true);
    expect(transport.scheduleReconnect(vi.fn(), 100)).toBe(false);
    expect(transport.hasReconnect()).toBe(true);
    transport.clearReconnect();
    expect(transport.hasReconnect()).toBe(false);
    expect(clearScheduledTimeout).toHaveBeenCalledTimes(1);
    transport.dispose();
  });
});
