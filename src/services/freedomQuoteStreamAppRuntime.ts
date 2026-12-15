import { normalizeFreedomQuote, type FreedomQuote } from './freedomMarketData';
import { resolveFreedomQuoteDailyBaseline } from './freedomQuoteDailyBaseline';
function buildStreamQuoteDetails(
  quote: FreedomQuote,
  freshness: 'fresh' | 'stale' | 'delayed' | 'unknown',
  receivedAt: number,
  requestStartedAt: number,
  requestSequence: number,
  baselineVerified: boolean
): Record<string, unknown> {
  return {
    marketState: quote.marketState || 'UNKNOWN',
    freshness,
    receivedAt,
    requestSequence,
    requestStartedAt,
    sourceTimestamp: quote.sourceTimestamp ?? undefined,
    transport: 'websocket',
    price: quote.price,
    dailyMoveBaselineVerified: baselineVerified,
    ...(baselineVerified && quote.previousClose !== null && quote.previousClose > 0
      ? { previousClose: quote.previousClose } : {}),
    ...(baselineVerified && quote.change !== null ? { change: quote.change } : {}),
    ...(baselineVerified && quote.changePercent !== null ? { changePercent: quote.changePercent } : {}),
    ...(quote.bid !== null && quote.bid !== undefined ? { bid: quote.bid } : {}),
    ...(quote.ask !== null && quote.ask !== undefined ? { ask: quote.ask } : {}),
    ...(quote.volume !== null && quote.volume !== undefined ? { volume: quote.volume } : {}),
    ...(quote.volumeValue !== null && quote.volumeValue !== undefined ? { volumeValue: quote.volumeValue } : {}),
    ...(quote.currency ? { currency: quote.currency } : {}),
    ...(quote.lastTradeTime ? { lastTradeTime: quote.lastTradeTime } : {}),
    ...(quote.utcOffset !== null && quote.utcOffset !== undefined ? { utcOffset: quote.utcOffset } : {}),
    ...(quote.serverTime ? { serverTime: quote.serverTime } : {})
  };
}

import { getQuoteStreamPauseResolution } from './marketSessionStatus';
import { createCoalescedFrameCallback, type FrameSchedule } from '../utils/coalescedFrameCallback';
import {
  createFreedomQuoteStreamRuntime,
  type FreedomQuoteStreamRuntime,
  type FreedomQuoteStreamStatus,
  type FreedomQuoteSocketLike
} from './freedomQuoteStreamRuntime';

export interface FreedomQuoteStreamAppRuntimeDependencies {
  createTicket: (tickers: string[]) => Promise<{ ticket: string }>;
  buildSocketUrl: (ticket: string) => string;
  createSocket?: (url: string) => FreedomQuoteSocketLike;
  getCurrentSessionKey: () => string;
  nextRequestSequence: () => number;
  resolveDailyBaseline?: (quote: FreedomQuote, now: number) => Promise<FreedomQuote>;
  recordQuote: (
    ticker: string,
    price: number,
    source: string,
    updatedAt: number,
    details: Record<string, unknown>,
    requestStartedAt: number
  ) => boolean;
  renderAfterUpdate: () => void;
  scheduleRenderFrame?: FrameSchedule;
  onStatus?: (status: FreedomQuoteStreamStatus, message?: string) => void;
}

/**
 * Adapts persistent public q events to the in-memory portfolio quote projection.
 * Quote ticks are volatile and must not trigger local or cloud persistence.
 */
export function createFreedomQuoteStreamAppRuntime(
  dependencies: FreedomQuoteStreamAppRuntimeDependencies
): FreedomQuoteStreamRuntime {
  const renderScheduler = createCoalescedFrameCallback(
    dependencies.renderAfterUpdate,
    dependencies.scheduleRenderFrame
  );
  const MAX_SYMBOLS_PER_STREAM = 10;
  let streams: FreedomQuoteStreamRuntime[] = [];
  let activeTickers: string[] = [];
  let activeSessionKey = '';
  let runtimeGeneration = 0;
  let streamStatuses: FreedomQuoteStreamStatus[] = [];
  let streamMessages: Array<string | undefined> = [];
  const latestQuoteSequenceByTicker = new Map<string, number>();

  const publishAggregateStatus = (): void => {
    if (streamStatuses.length === 0) {
      dependencies.onStatus?.('disconnected');
      return;
    }
    if (streamStatuses.every(status => status === 'connected')) {
      dependencies.onStatus?.('connected');
      return;
    }
    if (streamStatuses.every(status => status === 'blocked')) {
      dependencies.onStatus?.('blocked', streamMessages.find(Boolean));
      return;
    }
    if (streamStatuses.every(status => status === 'paused_market_closed')) {
      dependencies.onStatus?.('paused_market_closed');
      return;
    }
    if (streamStatuses.every(status => status === 'disconnected')) {
      dependencies.onStatus?.('disconnected');
      return;
    }
    if (streamStatuses.some(status =>
      status === 'reconnecting' || status === 'disconnected' ||
      status === 'blocked' || status === 'paused_market_closed'
    )) {
      dependencies.onStatus?.('reconnecting', streamMessages.find(Boolean));
      return;
    }
    dependencies.onStatus?.('connecting');
  };

  const createStream = (streamIndex: number, generation: number): FreedomQuoteStreamRuntime => createFreedomQuoteStreamRuntime({
    createTicket: dependencies.createTicket,
    buildSocketUrl: dependencies.buildSocketUrl,
    createSocket: dependencies.createSocket,
    getMarketPause: getQuoteStreamPauseResolution,
    onStatus: (status, message) => {
      if (generation !== runtimeGeneration || streamIndex >= streamStatuses.length) return;
      streamStatuses[streamIndex] = status;
      streamMessages[streamIndex] = message;
      publishAggregateStatus();
    },
    onQuote: (message, sessionKey) => {
      const currentSessionKey = dependencies.getCurrentSessionKey();
      if (!currentSessionKey || sessionKey !== currentSessionKey) return;

      const wireSymbol = message.symbol.trim().toUpperCase();
      const ticker = wireSymbol.endsWith('.US') ? wireSymbol.slice(0, -3) : wireSymbol;
      const quote = normalizeFreedomQuote({ q: [message.data] }, ticker);
      if (!quote || !Number.isFinite(quote.price) || quote.price <= 0) return;

      // The local browser receipt is the user-facing fetch time. Keep the
      // server-provided receive clock separate as an internal ordering signal;
      // it may be behind or ahead of the local clock.
      const receivedAt = Date.now();
      const orderingAt = Math.max(receivedAt, Number(message.receivedAt) || 0);
      const sourceTimestamp = quote.sourceTimestamp ?? undefined;
      const ageMs = sourceTimestamp === undefined ? null : orderingAt - sourceTimestamp;
      const freshness = ageMs === null ? 'unknown'
        : ageMs < 0 ? 'stale'
          : ageMs > 5 * 60 * 1000
            ? quote.marketState === 'CLOSED' ? 'delayed' : 'stale'
            : 'fresh';
      const requestSequence = dependencies.nextRequestSequence();
      latestQuoteSequenceByTicker.set(ticker, requestSequence);
      // Publish the latest price immediately. Until the historical close is
      // verified, explicitly clear any prior day's movement in the store.
      const unverifiedQuote = { ...quote, previousClose: null, change: null, changePercent: null };
      const initialDetails = buildStreamQuoteDetails(
        unverifiedQuote, freshness, receivedAt, orderingAt, requestSequence, false
      );
      if (dependencies.recordQuote(ticker, quote.price, 'Freedom TradeNet', receivedAt, initialDetails, orderingAt)) {
        renderScheduler.schedule();
      }

      const resolveBaseline = dependencies.resolveDailyBaseline ?? resolveFreedomQuoteDailyBaseline;
      void resolveBaseline(quote, receivedAt).then(verifiedQuote => {
        if (generation !== runtimeGeneration || sessionKey !== dependencies.getCurrentSessionKey()) return;
        if (latestQuoteSequenceByTicker.get(ticker) !== requestSequence) return;
        if (verifiedQuote.previousClose === null || verifiedQuote.previousClose <= 0) return;
        const verifiedDetails = buildStreamQuoteDetails(
          verifiedQuote, freshness, receivedAt, orderingAt, requestSequence, true
        );
        // Same request start/sequence is intentionally reused: this refines
        // metadata for the accepted tick and cannot outrank a later q event.
        if (dependencies.recordQuote(ticker, verifiedQuote.price, 'Freedom TradeNet', receivedAt, verifiedDetails, orderingAt)) {
          renderScheduler.schedule();
        }
      }).catch(() => {
        // The immediate price remains valid; an unavailable baseline means
        // daily movement stays unavailable until a later verified lookup.
      });
    }
  });

  const stop = (): void => {
    runtimeGeneration += 1;
    const previousStreams = streams;
    streams = [];
    activeTickers = [];
    activeSessionKey = '';
    latestQuoteSequenceByTicker.clear();
    streamStatuses = [];
    streamMessages = [];
    previousStreams.forEach((stream) => stream.stop());
    renderScheduler.cancel();
    dependencies.onStatus?.('disconnected');
  };

  const start = async (tickers: string[], sessionKey: string): Promise<boolean> => {
    const normalized = [...new Set(
      tickers.map((ticker) => ticker.trim().toUpperCase()).filter(Boolean)
    )].sort();
    if (normalized.length === 0 || !sessionKey) {
      stop();
      return false;
    }

    const unchanged = activeSessionKey === sessionKey &&
      activeTickers.length === normalized.length &&
      activeTickers.every((ticker, index) => ticker === normalized[index]) &&
      streams.length === Math.ceil(normalized.length / MAX_SYMBOLS_PER_STREAM);

    if (!unchanged) {
      stop();
      activeSessionKey = sessionKey;
      activeTickers = normalized;
      const groups: string[][] = [];
      for (let index = 0; index < normalized.length; index += MAX_SYMBOLS_PER_STREAM) {
        groups.push(normalized.slice(index, index + MAX_SYMBOLS_PER_STREAM));
      }
      const generation = runtimeGeneration;
      streamStatuses = groups.map(() => 'connecting' as const);
      streamMessages = groups.map(() => undefined);
      streams = groups.map((_, index) => createStream(index, generation));
      publishAggregateStatus();
    }

    const results = await Promise.all(streams.map((stream, index) => {
      const group = activeTickers.slice(
        index * MAX_SYMBOLS_PER_STREAM,
        (index + 1) * MAX_SYMBOLS_PER_STREAM
      );
      return stream.start(group, sessionKey).catch(() => false);
    }));
    return results.every(Boolean);
  };

  return {
    start,
    stop,
    isConnected: () => streams.length > 0 && streams.every((stream) => stream.isConnected()),
    isSocketOpen: () => streams.length > 0 && streams.every((stream) => stream.isSocketOpen()),
    isSubscribed: (ticker) => streams.some((stream) => stream.isSubscribed(ticker)),
    isForSession: (sessionKey) => Boolean(
      streams.length > 0 &&
      activeSessionKey === sessionKey &&
      streams.every((stream) => stream.isForSession(sessionKey))
    )
  };
}
