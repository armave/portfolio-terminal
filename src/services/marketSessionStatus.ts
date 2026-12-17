import {
  getUsEquityMarketSession,
  getUsEquityMarketSessionKey,
  getUsEquityNextQuoteRefreshAt,
  type UsEquityMarketSession
} from './marketSession';
import { getDateTimeFormatter } from '../utils/intlFormatters';

type ProviderMarketPhase = 'PREMARKET' | 'MARKET' | 'POSTMARKET' | 'CLOSED' | 'MIXED';

interface MarketSessionStatusSnapshot {
  status: string;
  updatedAt: number;
}

export interface MarketDataSessionResolution {
  session: UsEquityMarketSession | 'MIXED';
  sessionKey: string;
  source: 'provider' | 'calendar';
  providerStatusFresh: boolean;
}

export interface QuoteStreamPauseResolution {
  paused: boolean;
  retryAt: number | null;
  reason: 'provider-closed' | 'calendar-closed' | null;
}

const MARKET_STATUS_MAX_AGE_MS = 15 * 60 * 1000;
const MARKET_STATUS_FUTURE_TOLERANCE_MS = 60 * 1000;
const PROVIDER_CLOSED_RECHECK_MS = 5 * 60 * 1000;

let providerSnapshot: MarketSessionStatusSnapshot | null = null;

function normalizeProviderPhase(value: unknown): ProviderMarketPhase | null {
  const normalized = String(value ?? '').trim().toUpperCase()
    .replaceAll(' ', '').replaceAll('_', '').replaceAll('-', '');
  switch (normalized) {
    case 'PREV':
    case 'PRE':
    case 'PREPRE':
    case 'PREMARKET':
      return 'PREMARKET';
    case 'OPEN':
    case 'REGULAR':
    case 'TRADING':
    case 'MARKET':
      return 'MARKET';
    case 'POST':
    case 'POSTPOST':
    case 'POSTMARKET':
    case 'AFTER':
    case 'AFTERHOURS':
      return 'POSTMARKET';
    case 'CLOSE':
    case 'CLOSED':
      return 'CLOSED';
    case 'MIXED':
      return 'MIXED';
    default:
      return null;
  }
}

function isFresh(snapshot: MarketSessionStatusSnapshot | null, now: number): boolean {
  if (!snapshot || !Number.isFinite(snapshot.updatedAt)) return false;
  const age = now - snapshot.updatedAt;
  return age >= -MARKET_STATUS_FUTURE_TOLERANCE_MS && age <= MARKET_STATUS_MAX_AGE_MS;
}

function getNewYorkDateKey(now: number): string {
  const parts = getDateTimeFormatter('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(now));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value || '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

/** Store only the compact public provider phase, never raw exchange payloads. */
export function setMarketSessionStatusSnapshot(
  status: string | null | undefined,
  updatedAt: number | null | undefined
): void {
  const normalized = normalizeProviderPhase(status);
  if (!normalized || !Number.isFinite(updatedAt) || Number(updatedAt) < 0) {
    providerSnapshot = null;
    return;
  }
  providerSnapshot = { status: normalized, updatedAt: Number(updatedAt) };
}

export function clearMarketSessionStatusSnapshot(): void {
  providerSnapshot = null;
}

export function getMarketDataSessionResolution(now = Date.now()): MarketDataSessionResolution {
  if (isFresh(providerSnapshot, now)) {
    const phase = normalizeProviderPhase(providerSnapshot?.status);
    if (phase) {
      const session: UsEquityMarketSession | 'MIXED' = phase === 'PREMARKET'
        ? 'PRE'
        : phase === 'MARKET'
          ? 'REGULAR'
          : phase === 'POSTMARKET'
            ? 'POST'
            : phase;
      return {
        session,
        sessionKey: phase === 'CLOSED'
          ? `${getNewYorkDateKey(now)}:PROVIDER_CLOSED`
          : `${getNewYorkDateKey(now)}:${phase}`,
        source: 'provider',
        providerStatusFresh: true
      };
    }
  }

  const localSession = getUsEquityMarketSession(new Date(now));
  return {
    session: localSession,
    sessionKey: getUsEquityMarketSessionKey(new Date(now)),
    source: 'calendar',
    providerStatusFresh: false
  };
}

/** Fresh provider status wins; MIXED is deliberately not treated as fully closed. */
export function isMarketDataSessionClosed(now = Date.now()): boolean {
  return getMarketDataSessionResolution(now).session === 'CLOSED';
}

/** Next bounded re-evaluation for intentional quote-stream pauses. */
export function getQuoteStreamPauseResolution(now = Date.now()): QuoteStreamPauseResolution {
  const resolution = getMarketDataSessionResolution(now);
  if (resolution.session !== 'CLOSED') {
    return { paused: false, retryAt: null, reason: null };
  }

  if (resolution.source === 'provider') {
    return {
      paused: true,
      retryAt: now + PROVIDER_CLOSED_RECHECK_MS,
      reason: 'provider-closed'
    };
  }

  const nextQuoteWindow = getUsEquityNextQuoteRefreshAt(new Date(now));
  return {
    paused: true,
    retryAt: nextQuoteWindow?.getTime() ?? now + PROVIDER_CLOSED_RECHECK_MS,
    reason: 'calendar-closed'
  };
}
