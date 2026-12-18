import { getFreedomStreamLoginBlock, FREEDOM_STREAM_MAX_RETRY_DELAY_MS } from './freedomStreamRetryPolicy';

export type FreedomQuoteStreamStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'blocked'
  | 'paused_market_closed';

interface FreedomQuoteStreamMessage {
  type: 'quote';
  symbol: string;
  data: Record<string, unknown>;
  receivedAt: number;
}

type FreedomQuoteSocketEventMap = {
  open: Event;
  error: Event;
  message: MessageEvent;
  close: CloseEvent;
};

export interface FreedomQuoteSocketLike {
  readonly readyState: number;
  addEventListener<K extends keyof FreedomQuoteSocketEventMap>(
    type: K,
    listener: (event: FreedomQuoteSocketEventMap[K]) => void
  ): void;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

interface FreedomQuoteMarketPause {
  paused: boolean;
  retryAt?: number | null;
}

export interface FreedomQuoteStreamRuntimeDependencies {
  createTicket: (symbols: string[]) => Promise<{ ticket: string }>;
  buildSocketUrl: (ticket: string) => string;
  createSocket?: (url: string) => FreedomQuoteSocketLike;
  onQuote: (message: FreedomQuoteStreamMessage, sessionKey: string) => void;
  onStatus?: (status: FreedomQuoteStreamStatus, message?: string) => void;
  /** Pause reconnection only after a confirmed full closure; healthy sockets remain open and idle. */
  getMarketPause?: () => FreedomQuoteMarketPause;
  scheduleTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearScheduledTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  scheduleInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  clearScheduledInterval?: (handle: ReturnType<typeof setInterval>) => void;
  now?: () => number;
}

export interface FreedomQuoteStreamRuntime {
  start: (tickers: string[], sessionKey: string) => Promise<boolean>;
  stop: () => void;
  isConnected: () => boolean;
  isSocketOpen: () => boolean;
  isSubscribed: (ticker: string) => boolean;
  isForSession: (sessionKey: string) => boolean;
}

const QUOTE_STREAM_HEARTBEAT_MS = 20_000;
const QUOTE_STREAM_PONG_TIMEOUT_MS = 50_000;
const QUOTE_STREAM_CONNECT_TIMEOUT_MS = 12_000;
const QUOTE_STREAM_RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000];

function normalizeTickers(tickers: string[]): string[] {
  return [...new Set(tickers.map((ticker) => ticker.trim().toUpperCase()).filter(Boolean))].sort();
}

function parseStreamMessage(value: unknown): Record<string, unknown> | null {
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

/**
 * Owns one persistent browser WebSocket for the current authenticated account.
 * Credentials are used only to mint a one-use ticket over HTTPS; the browser
 * socket URL never contains the Gateway Secret or the TradeNet SID.
 */
export function createFreedomQuoteStreamRuntime(
  dependencies: FreedomQuoteStreamRuntimeDependencies
): FreedomQuoteStreamRuntime {
  const createSocket = dependencies.createSocket || ((url: string) => new WebSocket(url));
  const scheduleTimeout = dependencies.scheduleTimeout || ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearScheduledTimeout = dependencies.clearScheduledTimeout || ((handle) => clearTimeout(handle));
  const scheduleInterval = dependencies.scheduleInterval || ((callback, delayMs) => setInterval(callback, delayMs));
  const clearScheduledInterval = dependencies.clearScheduledInterval || ((handle) => clearInterval(handle));
  const now = dependencies.now || Date.now;

  let active = false;
  let requestedTickers: string[] = [];
  let activeSessionKey = '';
  let generation = 0;
  let socket: FreedomQuoteSocketLike | null = null;
  let connectPromise: Promise<boolean> | null = null;
  let heartbeatHandle: ReturnType<typeof setInterval> | null = null;
  let reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let connected = false;
  let lastPongAt = 0;
  let providerRetryAt = 0;
  let marketPaused = false;

  const reportStatus = (status: FreedomQuoteStreamStatus, message?: string): void => {
    dependencies.onStatus?.(status, message);
  };

  const clearHeartbeat = (): void => {
    if (heartbeatHandle !== null) {
      clearScheduledInterval(heartbeatHandle);
      heartbeatHandle = null;
    }
  };

  const clearReconnect = (): void => {
    if (reconnectHandle !== null) {
      clearScheduledTimeout(reconnectHandle);
      reconnectHandle = null;
    }
  };

  const scheduleReconnect = (runGeneration: number): void => {
    if (!active || runGeneration !== generation || reconnectHandle !== null) return;
    connected = false;

    const marketPause = dependencies.getMarketPause?.();
    if (marketPause?.paused) {
      marketPaused = true;
      reportStatus('paused_market_closed');
      const requestedDelay = Number.isFinite(marketPause.retryAt)
        ? Number(marketPause.retryAt) - now()
        : 5 * 60 * 1000;
      const delay = Math.min(
        Math.max(1_000, requestedDelay),
        FREEDOM_STREAM_MAX_RETRY_DELAY_MS
      );
      reconnectHandle = scheduleTimeout(() => {
        reconnectHandle = null;
        if (!active || runGeneration !== generation) return;
        const nextPause = dependencies.getMarketPause?.();
        if (nextPause?.paused) {
          scheduleReconnect(runGeneration);
          return;
        }
        marketPaused = false;
        reconnectAttempt = 0;
        const pending = connect(runGeneration);
        connectPromise = pending;
        void pending.catch(() => {
          if (connectPromise === pending) connectPromise = null;
        });
      }, delay);
      return;
    }

    marketPaused = false;
    reportStatus('reconnecting');
    const delay = QUOTE_STREAM_RECONNECT_DELAYS_MS[
      Math.min(reconnectAttempt, QUOTE_STREAM_RECONNECT_DELAYS_MS.length - 1)
    ];
    reconnectAttempt += 1;
    reconnectHandle = scheduleTimeout(() => {
      reconnectHandle = null;
      if (!active || runGeneration !== generation) return;
      const pending = connect(runGeneration);
      connectPromise = pending;
      void pending.catch(() => {
        if (connectPromise === pending) connectPromise = null;
      });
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
      void pending.catch(() => {
        if (connectPromise === pending) connectPromise = null;
      });
    }, delayMs);
  };

  const connect = async (runGeneration: number): Promise<boolean> => {
    reportStatus(reconnectAttempt === 0 ? 'connecting' : 'reconnecting');
    let ticket: { ticket: string };
    try {
      ticket = await dependencies.createTicket(requestedTickers);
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
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearScheduledTimeout(timeoutHandle);
        if (error) reject(error);
        else resolve(true);
      };
      const timeoutHandle = scheduleTimeout(() => {
        finish(new Error('Timed out while establishing the live TradeNet quote socket.'));
        try { nextSocket.close(4000, 'Quote stream connection timeout'); } catch { /* ignore */ }
      }, QUOTE_STREAM_CONNECT_TIMEOUT_MS);

      nextSocket.addEventListener('open', () => {
        if (!active || runGeneration !== generation) {
          try { nextSocket.close(1000, 'Quote stream no longer active'); } catch { /* ignore */ }
          return;
        }
        clearHeartbeat();
        lastPongAt = now();
        heartbeatHandle = scheduleInterval(() => {
          if (nextSocket.readyState !== 1) return;
          if (lastPongAt > 0 && now() - lastPongAt > QUOTE_STREAM_PONG_TIMEOUT_MS) {
            connected = false;
            reportStatus('disconnected', 'The live TradeNet quote stream heartbeat timed out.');
            try { nextSocket.close(4000, 'Quote stream heartbeat timeout'); } catch { /* close event may already be pending */ }
            return;
          }
          try { nextSocket.send('ping'); } catch { /* close event will reconnect */ }
        }, QUOTE_STREAM_HEARTBEAT_MS);
      });

      nextSocket.addEventListener('message', (event: any) => {
        if (!active || runGeneration !== generation || socket !== nextSocket) return;
        const envelope = parseStreamMessage(event?.data);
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
          if (message.type === 'ready' || (message.type === 'status' && message.status === 'connected')) {
            connected = true;
            lastPongAt = now();
            reconnectAttempt = 0;
            marketPaused = false;
            reportStatus('connected');
            if (message.type === 'ready') finish();
            continue;
          }
          if (message.type === 'quote' &&
              typeof message.symbol === 'string' &&
              message.data && typeof message.data === 'object' &&
              !Array.isArray(message.data)) {
            connected = true;
            dependencies.onQuote({
              type: 'quote',
              symbol: message.symbol,
              data: message.data as Record<string, unknown>,
              receivedAt: Number(message.receivedAt) || now()
            }, activeSessionKey);
            continue;
          }
          if (message.type === 'status' && message.status === 'reconnecting') {
            connected = false;
            reportStatus('reconnecting');
            continue;
          }
          if (message.type === 'error') {
            connected = false;
            reportStatus('reconnecting', typeof message.message === 'string' ? message.message : undefined);
            // Closing triggers the bounded reconnect path with a fresh one-use ticket.
            try { nextSocket.close(1011, 'TradeNet quote stream reported an error'); } catch { /* close event may already be pending */ }
            return;
          }
        }
      });

nextSocket.addEventListener('error', () => {
        finish(new Error('The live TradeNet quote socket encountered a connection error.'));
      });

      nextSocket.addEventListener('close', (event) => {
        // A retired socket may close after its replacement has installed a new
        // heartbeat. It may settle its own connect promise, but cannot mutate
        // shared connection state owned by the current generation.
        if (runGeneration !== generation || socket !== nextSocket) {
          if (!settled) finish(new Error('The live TradeNet quote socket closed before it became ready.'));
          return;
        }
        clearHeartbeat();
        connected = false;
        lastPongAt = 0;
        socket = null;
        if (!settled) finish(new Error('The live TradeNet quote socket closed before it became ready.'));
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

  const start = async (tickers: string[], sessionKey: string): Promise<boolean> => {
    const normalized = normalizeTickers(tickers);
    if (normalized.length === 0 || !sessionKey) {
      stop();
      return false;
    }
    if (normalized.length > 10) {
      throw new Error('The live quote stream supports at most 10 tickers per account session.');
    }

    const unchanged = active &&
      activeSessionKey === sessionKey &&
      requestedTickers.length === normalized.length &&
      requestedTickers.every((ticker, index) => ticker === normalized[index]);

    if (unchanged) {
      // The browser socket remains open while the Durable Object reconnects
      // its upstream TradeNet socket. Do not mint another ticket/socket during
      // that server-side recovery window. A market-closed pause is different:
      // re-evaluate it on each scheduled start so a fresh provider-open phase
      // can resume immediately without waiting for the old pause timeout.
      if (providerRetryAt > now() || connected || socket?.readyState === 1) return true;
      if (connectPromise) return connectPromise;
      if (reconnectHandle !== null) {
        const marketPause = dependencies.getMarketPause?.();
        if (marketPaused && !marketPause?.paused) {
          clearReconnect();
          marketPaused = false;
          reconnectAttempt = 0;
        } else {
          return true;
        }
      }
    } else {
      generation += 1;
      clearReconnect();
      clearHeartbeat();
      const previousSocket = socket;
      socket = null;
      if (previousSocket) {
        try { previousSocket.close(1000, 'Quote stream subscription changed'); } catch { /* ignore */ }
      }
      active = true;
      connected = false;
      lastPongAt = 0;
      requestedTickers = normalized;
      activeSessionKey = sessionKey;
      reconnectAttempt = 0;
      providerRetryAt = 0;
    }

    const runGeneration = generation;
    // Always attempt the initial handshake. Market-closed pausing applies only
    // after a real socket/ticket failure, not before observing broker availability.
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
    requestedTickers = [];
    activeSessionKey = '';
    reconnectAttempt = 0;
    providerRetryAt = 0;
    marketPaused = false;
    clearReconnect();
    clearHeartbeat();
    const previousSocket = socket;
    socket = null;
    connectPromise = null;
    if (previousSocket) {
      try { previousSocket.close(1000, 'Quote stream stopped'); } catch { /* ignore */ }
    }
    reportStatus('disconnected');
  }

  return {
    start,
    stop,
    isConnected: () => connected && socket?.readyState === 1 && lastPongAt > 0 && now() - lastPongAt <= QUOTE_STREAM_PONG_TIMEOUT_MS,
    isSocketOpen: () => active && socket?.readyState === 1,
    isSubscribed: (ticker) => requestedTickers.includes(ticker.trim().toUpperCase()),
    isForSession: (sessionKey) => active && activeSessionKey === sessionKey
  };
}
