export type FreedomStreamSocketEventMap = {
  open: Event;
  error: Event;
  message: MessageEvent;
  close: CloseEvent;
};

export interface FreedomStreamSocketLike {
  readonly readyState: number;
  addEventListener<K extends keyof FreedomStreamSocketEventMap>(
    type: K,
    listener: (event: FreedomStreamSocketEventMap[K]) => void
  ): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface FreedomStreamTimerDependencies {
  scheduleTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearScheduledTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  scheduleInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  clearScheduledInterval?: (handle: ReturnType<typeof setInterval>) => void;
  now?: () => number;
}

export interface FreedomStreamHeartbeatOptions<TSocket extends FreedomStreamSocketLike> {
  intervalMs: number;
  staleAfterMs: number;
  onStale: (socket: TSocket) => void;
}

export interface FreedomStreamTransport<TSocket extends FreedomStreamSocketLike> {
  openTicketedSocket<TTicket extends { ticket: string }>(
    acquireTicket: () => Promise<TTicket>,
    isCurrent?: () => boolean,
    onSocketCreated?: (socket: TSocket, ticket: TTicket) => void
  ): Promise<{ ticket: TTicket; socket: TSocket } | null>;
  startHeartbeat(socket: TSocket, options: FreedomStreamHeartbeatOptions<TSocket>): void;
  touchHeartbeat(): void;
  hasFreshHeartbeat(staleAfterMs: number): boolean;
  clearHeartbeat(socket?: TSocket): void;
  scheduleTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  scheduleInterval(callback: () => void, delayMs: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
  scheduleReconnect(callback: () => void, delayMs: number): boolean;
  clearReconnect(): void;
  hasReconnect(): boolean;
  releaseSocket(socket: TSocket): void;
  closeSocket(socket: TSocket | null, code?: number, reason?: string): void;
  dispose(code?: number, reason?: string): void;
  now(): number;
}

/**
 * Shared owner of ticketed socket creation and all transport timers.
 * Stream runtimes retain message, subscription and status policy; this module
 * guarantees that their timers and open sockets have one disposal boundary.
 */
export function createFreedomStreamTransport<TSocket extends FreedomStreamSocketLike>(
  dependencies: FreedomStreamTimerDependencies & {
    createSocket?: (url: string) => TSocket;
    buildSocketUrl: (ticket: string) => string;
  }
): FreedomStreamTransport<TSocket> {
  const createSocket = dependencies.createSocket ||
    ((url: string) => new WebSocket(url) as unknown as TSocket);
  const scheduleNativeTimeout = dependencies.scheduleTimeout ||
    ((callback, delay) => setTimeout(callback, delay));
  const clearNativeTimeout = dependencies.clearScheduledTimeout ||
    ((handle) => globalThis.clearTimeout(handle));
  const scheduleNativeInterval = dependencies.scheduleInterval ||
    ((callback, delay) => setInterval(callback, delay));
  const clearNativeInterval = dependencies.clearScheduledInterval ||
    ((handle) => globalThis.clearInterval(handle));
  const readNow = dependencies.now || Date.now;

  const timeouts = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const sockets = new Set<TSocket>();
  let reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  let heartbeatHandle: ReturnType<typeof setInterval> | null = null;
  let heartbeatSocket: TSocket | null = null;
  let lastPongAt = 0;

  const scheduleTimeout = (callback: () => void, delayMs: number): ReturnType<typeof setTimeout> => {
    let handle: ReturnType<typeof setTimeout>;
    handle = scheduleNativeTimeout(() => {
      timeouts.delete(handle);
      if (reconnectHandle === handle) reconnectHandle = null;
      callback();
    }, delayMs);
    timeouts.add(handle);
    return handle;
  };

  const clearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    if (!timeouts.delete(handle)) return;
    clearNativeTimeout(handle);
    if (reconnectHandle === handle) reconnectHandle = null;
  };

  const scheduleInterval = (callback: () => void, delayMs: number): ReturnType<typeof setInterval> => {
    const handle = scheduleNativeInterval(callback, delayMs);
    intervals.add(handle);
    return handle;
  };

  const clearInterval = (handle: ReturnType<typeof setInterval>): void => {
    if (!intervals.delete(handle)) return;
    clearNativeInterval(handle);
    if (heartbeatHandle === handle) {
      heartbeatHandle = null;
      heartbeatSocket = null;
      lastPongAt = 0;
    }
  };

  const clearHeartbeat = (socket?: TSocket): void => {
    if (socket && heartbeatSocket !== socket) return;
    if (heartbeatHandle !== null) clearInterval(heartbeatHandle);
    heartbeatHandle = null;
    heartbeatSocket = null;
    lastPongAt = 0;
  };

  return {
    async openTicketedSocket<TTicket extends { ticket: string }>(
      acquireTicket: () => Promise<TTicket>,
      isCurrent: () => boolean = () => true,
      onSocketCreated?: (socket: TSocket, ticket: TTicket) => void
    ): Promise<{ ticket: TTicket; socket: TSocket } | null> {
      const ticket = await acquireTicket();
      if (!isCurrent()) return null;
      const socket = createSocket(dependencies.buildSocketUrl(ticket.ticket));
      sockets.add(socket);
      onSocketCreated?.(socket, ticket);
      return { ticket, socket };
    },
    startHeartbeat(socket, options) {
      clearHeartbeat();
      heartbeatSocket = socket;
      lastPongAt = readNow();
      heartbeatHandle = scheduleInterval(() => {
        if (socket.readyState !== 1) return;
        if (lastPongAt > 0 && readNow() - lastPongAt > options.staleAfterMs) {
          clearHeartbeat(socket);
          options.onStale(socket);
          return;
        }
        try { socket.send('ping'); } catch { /* socket close handler owns recovery */ }
      }, options.intervalMs);
    },
    touchHeartbeat() {
      lastPongAt = readNow();
    },
    hasFreshHeartbeat(staleAfterMs) {
      return lastPongAt > 0 && readNow() - lastPongAt <= staleAfterMs;
    },
    clearHeartbeat,
    scheduleTimeout,
    clearTimeout,
    scheduleInterval,
    clearInterval,
    scheduleReconnect(callback, delayMs) {
      if (reconnectHandle !== null) return false;
      reconnectHandle = scheduleTimeout(callback, delayMs);
      return true;
    },
    clearReconnect() {
      if (reconnectHandle !== null) clearTimeout(reconnectHandle);
      reconnectHandle = null;
    },
    hasReconnect() {
      return reconnectHandle !== null;
    },
    releaseSocket(socket) {
      sockets.delete(socket);
      clearHeartbeat(socket);
    },
    closeSocket(socket, code, reason) {
      if (!socket) return;
      sockets.delete(socket);
      clearHeartbeat(socket);
      if (socket.readyState < 2) {
        try { socket.close(code, reason); } catch { /* close event may already be pending */ }
      }
    },
    dispose(code = 1000, reason = 'Freedom stream disposed') {
      for (const handle of [...timeouts]) clearTimeout(handle);
      for (const handle of [...intervals]) clearInterval(handle);
      reconnectHandle = null;
      clearHeartbeat();
      for (const socket of sockets) {
        if (socket.readyState < 2) {
          try { socket.close(code, reason); } catch { /* close event may already be pending */ }
        }
      }
      sockets.clear();
      lastPongAt = 0;
    },
    now: readNow
  };
}
