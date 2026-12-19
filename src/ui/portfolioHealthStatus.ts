import type { QuoteFreshnessSummary } from '../utils/formatters';

export type PortfolioQuoteHealthState = 'current' | 'delayed' | 'attention' | 'unknown';
export type AccountStreamHealthState = 'live' | 'verified' | 'waiting' | 'connecting' | 'fallback' | 'blocked';
export type TradeHistoryHealthState = 'confirmed' | 'cached' | 'unknown';

export function resolvePortfolioQuoteHealthState(summary: QuoteFreshnessSummary): PortfolioQuoteHealthState {
  if (summary.total <= 0) return 'unknown';
  if (summary.stale > 0 || summary.unknown > 0 || summary.unavailable > 0) return 'attention';
  if (summary.delayed > 0) return 'delayed';
  return 'current';
}

export function resolveAccountStreamHealthState(input: {
  connected: boolean;
  connectionStatus: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'blocked';
  portfolioReceived: boolean;
  ordersReceived: boolean;
  lastRestProbeAt?: number;
  now?: number;
}): AccountStreamHealthState {
  if (input.connected && input.portfolioReceived && input.ordersReceived) {
    const probeAge = (input.now ?? Date.now()) - (input.lastRestProbeAt ?? 0);
    if (input.lastRestProbeAt && probeAge >= 0 && probeAge <= 15 * 60 * 1000) return 'verified';
    return 'live';
  }
  if (input.connected) return 'waiting';
  if (input.connectionStatus === 'blocked') return 'blocked';
  if (input.connectionStatus === 'connecting') return 'connecting';
  return 'fallback';
}

export function resolveTradeHistoryHealthState(
  lastProviderRefreshAt: number | null,
  cachedExecutionCount: number
): TradeHistoryHealthState {
  if (typeof lastProviderRefreshAt === 'number' && Number.isFinite(lastProviderRefreshAt) && lastProviderRefreshAt > 0) {
    return 'confirmed';
  }
  return Number.isFinite(cachedExecutionCount) && cachedExecutionCount > 0 ? 'cached' : 'unknown';
}
