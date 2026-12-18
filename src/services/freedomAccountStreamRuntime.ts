import { getFreedomStreamLoginBlock, FREEDOM_STREAM_MAX_RETRY_DELAY_MS } from './freedomStreamRetryPolicy';

type FreedomAccountStreamStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'blocked';

type FreedomAccountSocketEventMap = {
  open: Event;
  error: Event;
  message: MessageEvent;
  close: CloseEvent;
};

export interface FreedomAccountSocketLike {
  readonly readyState: number;
  addEventListener<K extends keyof FreedomAccountSocketEventMap>(
    type: K,
    listener: (event: FreedomAccountSocketEventMap[K]) => void
  ): void;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

export interface FreedomAccountStreamRuntimeDependencies {
  createTicket: () => Promise<{ ticket: string }>;
  buildSocketUrl: (ticket: string) => string;
  createSocket?: (url: string) => FreedomAccountSocketLike;
  getCurrentSessionKey: () => string;
  onPortfolio: (data: unknown, sessionKey: string, receivedAt: number) => boolean | void;
  onOrders: (data: unknown, sessionKey: string, receivedAt: number) => boolean | void;
  onStatus?: (status: FreedomAccountStreamStatus, message?: string) => void;
  scheduleTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearScheduledTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  scheduleInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  clearScheduledInterval?: (handle: ReturnType<typeof setInterval>) => void;
  now?: () => number;
}

export interface FreedomAccountStreamRuntime {
  start: (sessionKey: string) => Promise<boolean>;
  stop: () => void;
  isConnected: () => boolean;
}

const HEARTBEAT_MS = 20_000;
const PONG_TIMEOUT_MS = 50_000;
const CONNECT_TIMEOUT_MS = 12_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000];

function parseMessage(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/** Owns the private account stream; the broker SID never reaches the browser. */
export function createFreedomAccountStreamRuntime(
  dependencies: FreedomAccountStreamRuntimeDependencies
): FreedomAccountStreamRuntime {
  const createSocket = dependencies.createSocket || ((url: string) => new WebSocket(url));
  const scheduleTimeout = dependencies.scheduleTimeout || ((callback, delay) => setTimeout(callback, delay));
  const clearTimeoutHandle = dependencies.clearScheduledTimeout || ((handle) => clearTimeout(handle));
  const scheduleInterval = dependencies.scheduleInterval || ((callback, delay) => setInterval(callback, delay));
  const clearIntervalHandle = dependencies.clearScheduledInterval || ((handle) => clearInterval(handle));
  const now = dependencies.now || Date.now;

  let active = false;
  let activeSessionKey = '';
  let generation = 0;
  let socket: FreedomAccountSocketLike | null = null;
  let connectPromise: Promise<boolean> | null = null;
  let heartbeatHandle: ReturnType<typeof setInterval> | null = null;
  let reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let connected = false;
  let lastPongAt = 0;
  let providerRetryAt = 0;

  const reportStatus = (status: FreedomAccountStreamStatus, message?: string): void => {
    dependencies.onStatus?.(status, message);
  };

  const clearHeartbeat = (): void => {
    if (heartbeatHandle !== null) {
      clearIntervalHandle(heartbeatHandle);
      heartbeatHandle = null;
    }
  };

  const clearReconnect = (): void => {
    if (reconnectHandle !== null) {
      clearTimeoutHandle(reconnectHandle);
      reconnectHandle = null;
    }
  };

  const scheduleReconnect = (runGeneration: number): void => {
    if (!active || runGeneration !== generation || reconnectHandle !== null) return;
    connected = false;
    reportStatus('reconnecting');
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    reconnectAttempt += 1;
    reconnectHandle = scheduleTimeout(() => {
      reconnectHandle = null;
      if (!active || runGeneration !== generation) return;
      const pending = connect(runGeneration);
      connectPromise = pending;
      void pending.finally(() => {
        if (connectPromise === pending) connectPromise = null;
      }).catch(() => undefined);
    }, delay);
  };

  const scheduleProviderRetry = (runGeneration: number, retryAt: number): void => {
    if (!active || runGeneration !== generation || reconnectHandle !== null) return;
    const delayMs = Math.min(Math.max(0, retryAt - now()), FREEDOM_STREAM_MAX_RETRY_DELAY_MS);
    reconnectHandle = scheduleTimeout(() => {
      reconnectHandle = null;
      if (!active || runGeneration !== generation) return;
      if (now() < retryAt) {
        scheduleProviderRetry(runGeneration, retryAt);
        return;
      }
      providerRetryAt = 0;
      const pending = connect(runGeneration);
      connectPromise = pending;
      void pending.finally(() => {
        if (connectPromise === pending) connectPromise = null;
      }).catch(() => undefined);
    }, delayMs);
  };

  const connect = async (runGeneration: number): Promise<boolean> => {
    reportStatus(reconnectAttempt === 0 ? 'connecting' : 'reconnecting');
    let ticket: { ticket: string };
    try {
      ticket = await dependencies.createTicket();
      providerRetryAt = 0;
    } catch (error) {
      const loginBlock = getFreedomStreamLoginBlock(error, now());
      if (loginBlock && active && runGeneration === generation) {
        connected = false;
        lastPongAt = 0;
        providerRetryAt = loginBlock.retryAfterMs === null
          ? Number.POSITIVE_INFINITY
          : now() + loginBlock.retryAfterMs;
        reportStatus('blocked', loginBlock.message);
        if (loginBlock.retryAfterMs !== null) {
          scheduleProviderRetry(runGeneration, providerRetryAt);
        }
        return false;
      }
      if (active && runGeneration === generation) scheduleReconnect(runGeneration);
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (!active || runGeneration !== generation) return false;

    const nextSocket = createSocket(dependencies.buildSocketUrl(ticket.ticket));
    socket = nextSocket;

    return await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (timeoutHandle !== null) clearTimeoutHandle(timeoutHandle);
        if (error) reject(error);
        else resolve(true);
      };
      timeoutHandle = scheduleTimeout(() => {
        finish(new Error('Timed out while establishing the TradeNet account stream.'));
        try { nextSocket.close(4000, 'Account stream connection timeout'); } catch { /* ignore */ }
      }, CONNECT_TIMEOUT_MS);

      nextSocket.addEventListener('open', () => {
        if (!active || runGeneration !== generation) {
          try { nextSocket.close(1000, 'Account stream no longer active'); } catch { /* ignore */ }
          return;
        }
        clearHeartbeat();
        lastPongAt = now();
        heartbeatHandle = scheduleInterval(() => {
          if (nextSocket.readyState !== 1) return;
          if (lastPongAt > 0 && now() - lastPongAt > PONG_TIMEOUT_MS) {
            connected = false;
            reportStatus('disconnected', 'TradeNet account stream heartbeat timed out.');
            try { nextSocket.close(4000, 'Account stream heartbeat timeout'); } catch { /* close event may already be pending */ }
            return;
          }
          try { nextSocket.send('ping'); } catch { /* close event will reconnect */ }
        }, HEARTBEAT_MS);
      });

      nextSocket.addEventListener('message', (event: any) => {
        if (!active || runGeneration !== generation || socket !== nextSocket) return;
        if (event?.data === 'pong') {
          lastPongAt = now();
          return;
        }
        const envelope = parseMessage(event?.data);
        if (!envelope) return;
        const messages = envelope.type === 'batch' && Array.isArray(envelope.messages)
          ? envelope.messages : [envelope];
        for (const candidate of messages) {
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
          const message = candidate as Record<string, unknown>;
          if (message.type === 'pong') {
            lastPongAt = now();
            continue;
          }
          if (message.type === 'ready' ||
              (message.type === 'status' && message.status === 'connected')) {
            connected = true;
            lastPongAt = now();
            reconnectAttempt = 0;
            reportStatus('connected');
            if (message.type === 'ready') finish();
            continue;
          }
          if (message.type === 'status' && message.status === 'reconnecting') {
            connected = false;
            reportStatus('reconnecting', typeof message.message === 'string' ? message.message : undefined);
            continue;
          }
          if (message.type === 'error') {
            connected = false;
            reportStatus('reconnecting', typeof message.message === 'string' ? message.message : undefined);
            // Do not leave an authenticated but unusable browser socket open:
            // close triggers the bounded reconnect path with a fresh one-use ticket.
            try { nextSocket.close(1011, 'TradeNet account stream reported an error'); } catch { /* close event may already be pending */ }
            return;
          }

          const sessionKey = dependencies.getCurrentSessionKey();
          if (!sessionKey || sessionKey !== activeSessionKey) continue;
          const receivedAt = Number(message.receivedAt) || now();
          if (message.type === 'portfolio' && message.data && typeof message.data === 'object') {
            dependencies.onPortfolio(message.data, activeSessionKey, receivedAt);
            continue;
          }
          if (message.type === 'orders' && message.data && typeof message.data === 'object') {
            dependencies.onOrders(message.data, activeSessionKey, receivedAt);
          }
        }
      });

nextSocket.addEventListener('error', () => {
        finish(new Error('The TradeNet account stream encountered a connection error.'));
        try { nextSocket.close(1011, 'Account stream connection error'); } catch { /* close event may already be pending */ }
      });

      nextSocket.addEventListener('close', (event) => {
        // A retired socket may close after its replacement has installed a new
        // heartbeat. It may settle its own connect promise, but cannot mutate
        // shared connection state owned by the current generation.
        if (runGeneration !== generation || socket !== nextSocket) {
          if (!settled) finish(new Error('The TradeNet account stream closed before it became ready.'));
          return;
        }
        clearHeartbeat();
        connected = false;
        lastPongAt = 0;
        socket = null;
        if (!settled) finish(new Error('The TradeNet account stream closed before it became ready.'));
        if (active) {
          reportStatus('disconnected', typeof event?.reason === 'string' ? event.reason : undefined);
          scheduleReconnect(runGeneration);
        }
      });
    }).catch((error: unknown) => {
      if (runGeneration === generation && socket === nextSocket) {
        clearHeartbeat();
        connected = false;
        lastPongAt = 0;
        socket = null;
        if (active) scheduleReconnect(runGeneration);
      }
      throw error instanceof Error ? error : new Error(String(error));
    });
  };

  const start = async (sessionKey: string): Promise<boolean> => {
    if (!sessionKey) {
      stop();
      return false;
    }
    if (active && activeSessionKey === sessionKey) {
      if (providerRetryAt > now() || connected || socket?.readyState === 1 || reconnectHandle !== null) return true;
      if (connectPromise) return connectPromise;
    } else {
      generation += 1;
      clearReconnect();
      clearHeartbeat();
      const previousSocket = socket;
      socket = null;
      if (previousSocket) {
        try { previousSocket.close(1000, 'Account session changed'); } catch { /* ignore */ }
      }
      active = true;
      connected = false;
      activeSessionKey = sessionKey;
      reconnectAttempt = 0;
      providerRetryAt = 0;
    }

    const runGeneration = generation;
    const pending = connect(runGeneration);
    connectPromise = pending;
    try {
      return await pending;
    } finally {
      if (connectPromise === pending) connectPromise = null;
    }
  };

  function stop(): void {
    active = false;
    generation += 1;
    connected = false;
    lastPongAt = 0;
    activeSessionKey = '';
    reconnectAttempt = 0;
    providerRetryAt = 0;
    clearReconnect();
    clearHeartbeat();
    const previousSocket = socket;
    socket = null;
    connectPromise = null;
    if (previousSocket) {
      try { previousSocket.close(1000, 'Account stream stopped'); } catch { /* ignore */ }
    }
    reportStatus('disconnected');
  }

  return {
    start,
    stop,
    isConnected: () => connected && socket?.readyState === 1 && lastPongAt > 0 && now() - lastPongAt <= PONG_TIMEOUT_MS
  };
}
