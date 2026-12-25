import { useEffect, useState } from 'preact/hooks';
import { useSharedUiClock } from '../ui/useSharedUiClock';
import { fetchFreedomMarketStatus, type FreedomMarketStatusResponse } from '../services/api';
import { getAppLanguage, translateText } from '../services/i18n';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import type { AuthUser } from '../services/api';
import {
  getUsEquityMarketSession,
  getUsEquityNextTransitionAt,
  type UsEquityMarketSession
} from '../services/marketSession';
import {
  clearMarketSessionStatusSnapshot,
  setMarketSessionStatusLoading,
  setMarketSessionStatusSnapshot,
  setMarketSessionStatusUnavailable
} from '../services/marketSessionStatus';

const MARKET_STATUS_REFRESH_MS = 5 * 60 * 1000;

export interface MarketStatusRefreshEnvironment {
  isVisible: () => boolean;
  setInterval: (callback: () => void, intervalMs: number) => number;
  clearInterval: (intervalId: number) => void;
  addVisibilityChangeListener: (listener: () => void) => void;
  removeVisibilityChangeListener: (listener: () => void) => void;
}

/** Owns the authenticated market-status cadence and pauses it while the page is hidden. */
export function createMarketStatusRefreshScheduler(
  refresh: () => void,
  isEnabled: () => boolean,
  environment: MarketStatusRefreshEnvironment
) {
  let intervalId: number | undefined;
  let disposed = false;

  const clear = (): void => {
    if (intervalId === undefined) return;
    environment.clearInterval(intervalId);
    intervalId = undefined;
  };

  const start = (): void => {
    if (disposed || !isEnabled() || !environment.isVisible() || intervalId !== undefined) return;
    intervalId = environment.setInterval(() => {
      if (disposed || !isEnabled() || !environment.isVisible()) {
        clear();
        return;
      }
      refresh();
    }, MARKET_STATUS_REFRESH_MS);
  };

  const handleVisibilityChange = (): void => {
    if (!environment.isVisible()) {
      clear();
      return;
    }
    start();
    if (!disposed && isEnabled()) refresh();
  };

  environment.addVisibilityChangeListener(handleVisibilityChange);

  return {
    start,
    stop: clear,
    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      clear();
      environment.removeVisibilityChangeListener(handleVisibilityChange);
    }
  };
}

export type MarketSessionStatus = 'PREMARKET' | 'MARKET' | 'POSTMARKET' | 'OVERNIGHT' | 'CLOSED' | 'MIXED';

/** Prevents a response started under an older session from updating the current UI. */
export function isCurrentMarketStatusRequest(
  active: boolean,
  requestGeneration: number,
  currentGeneration: number
): boolean {
  return active && requestGeneration === currentGeneration;
}


export function normalizeMarketSessionStatus(status: string | null | undefined): MarketSessionStatus | null {
  const normalized = String(status || '').trim().toUpperCase().replaceAll(' ', '').replaceAll('_', '').replaceAll('-', '');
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
    case 'OVERNIGHT':
    case 'OVERNIGHTSESSION':
      return 'OVERNIGHT';
    case 'CLOSE':
    case 'CLOSED':
      return 'CLOSED';
    case 'MIXED':
      return 'MIXED';
    default:
      return null;
  }
}

export function getMarketStatusRoleLabel(isAdmin: boolean): string {
  return translateText(isAdmin ? 'Portfolio market' : 'Your market');
}

export function getMarketStatusLabel(status: string | null | undefined, isAdmin = true): string {
  const normalized = normalizeMarketSessionStatus(status);
  switch (normalized) {
    case 'PREMARKET': return translateText(isAdmin ? 'Pre-market' : 'Pre-market session');
    case 'MARKET': return translateText(isAdmin ? 'Market open' : 'Regular session');
    case 'POSTMARKET': return translateText(isAdmin ? 'Postmarket' : 'After-hours trading');
    case 'OVERNIGHT': return translateText(isAdmin ? 'Overnight' : 'Overnight trading session');
    case 'CLOSED': return translateText(isAdmin ? 'Closed' : 'Market closed');
    case 'MIXED': return translateText(isAdmin ? 'Mixed status' : 'Exchanges differ');
    default: return translateText(isAdmin ? 'Unavailable' : 'Status unavailable');
  }
}

export function getMarketStatusTone(status: string | null | undefined): 'open' | 'overnight' | 'premarket' | 'postmarket' | 'closed' | 'unknown' {
  switch (normalizeMarketSessionStatus(status)) {
    case 'MARKET': return 'open';
    case 'OVERNIGHT': return 'overnight';
    case 'PREMARKET': return 'premarket';
    case 'POSTMARKET': return 'postmarket';
    case 'CLOSED': return 'closed';
    default: return 'unknown';
  }
}

const MARKET_STATUS_MAX_AGE_MS = 15 * 60 * 1000;
const MARKET_STATUS_FUTURE_TOLERANCE_MS = 60 * 1000;

export function getCalendarMarketStatus(now = new Date()): MarketSessionStatus {
  const session = getUsEquityMarketSession(now);
  return session === 'PRE'
    ? 'PREMARKET'
    : session === 'REGULAR'
      ? 'MARKET'
      : session === 'POST'
        ? 'POSTMARKET'
        : session === 'OVERNIGHT'
          ? 'OVERNIGHT'
          : 'CLOSED';
}

/** Fresh TradeNet phases remain authoritative except CLOSED during the eligible local overnight window. */
export function resolveEffectiveMarketStatus(
  providerStatus: string | null | undefined,
  updatedAt: number | null | undefined,
  now = new Date()
): MarketSessionStatus {
  const normalized = normalizeMarketSessionStatus(providerStatus);
  const calendarStatus = getCalendarMarketStatus(now);
  const age = Number.isFinite(updatedAt) ? now.getTime() - Number(updatedAt) : Number.POSITIVE_INFINITY;
  if (normalized && age >= -MARKET_STATUS_FUTURE_TOLERANCE_MS && age <= MARKET_STATUS_MAX_AGE_MS) {
    // TradeNet may continue to report CLOSED while its quote stream is already
    // delivering the newly enabled overnight session. Overlay only that one
    // scheduled phase; retain every other fresh provider state, including MIXED.
    return normalized === 'CLOSED' && calendarStatus === 'OVERNIGHT'
      ? 'OVERNIGHT'
      : normalized;
  }
  return calendarStatus;
}

/** Display the resolved provider-or-New-York-calendar phase during the initial provider load. */
export function getMarketStatusDisplayLabel(
  providerStatus: string | null | undefined,
  updatedAt: number | null | undefined,
  isAdmin: boolean,
  now = new Date()
): string {
  return getMarketStatusLabel(resolveEffectiveMarketStatus(providerStatus, updatedAt, now), isAdmin);
}

/** Do not show a calendar-derived countdown when a fresh broker state disagrees with the local calendar. */
export function getEffectiveMarketStatusCountdownParts(
  providerStatus: string | null | undefined,
  updatedAt: number | null | undefined,
  now = new Date()
): MarketStatusCountdownParts | null {
  const effective = resolveEffectiveMarketStatus(providerStatus, updatedAt, now);
  if (effective === 'MIXED' || effective !== getCalendarMarketStatus(now)) return null;
  return getMarketStatusCountdownParts(effective, now);
}

export function getEffectiveMarketStatusCountdown(
  providerStatus: string | null | undefined,
  updatedAt: number | null | undefined,
  now = new Date()
): string | null {
  const parts = getEffectiveMarketStatusCountdownParts(providerStatus, updatedAt, now);
  return parts ? `${parts.label}${parts.time}` : null;
}

export function formatMarketCountdown(remainingMs: number): string {
  const totalMinutes = Math.ceil(Math.max(0, remainingMs) / 60_000);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  const hasDays = totalMinutes > 24 * 60;
  const days = hasDays ? Math.floor(hours / 24) : 0;
  const remainingHours = hours % 24;
  const template = hasDays
    ? remainingHours > 0
      ? '{days}d {hours}h'
      : '{days}d'
    : hours > 0
      ? minutes > 0 ? '{hours}h {minutes}m' : '{hours}h'
      : '{minutes}m';

  return translateText(template)
    .replace('{days}', String(days))
    .replace('{hours}', String(hasDays ? remainingHours : hours))
    .replace('{minutes}', String(minutes));
}

export function getMarketStatusTransitionAt(status: string | null | undefined, now = new Date()): Date | null {
  const normalized = normalizeMarketSessionStatus(status);
  if (!normalized || normalized === 'MIXED') return null;

  const session: UsEquityMarketSession = normalized === 'PREMARKET'
    ? 'PRE'
    : normalized === 'MARKET'
      ? 'REGULAR'
      : normalized === 'POSTMARKET'
        ? 'POST'
        : normalized === 'OVERNIGHT'
          ? 'OVERNIGHT'
          : 'CLOSED';
  return getUsEquityNextTransitionAt(session, now);
}

export interface MarketStatusCountdownParts {
  label: string;
  time: string;
}

export function getMarketStatusCountdownParts(
  status: string | null | undefined,
  now = new Date()
): MarketStatusCountdownParts | null {
  const normalized = normalizeMarketSessionStatus(status);
  const transitionAt = getMarketStatusTransitionAt(status, now);
  if (!normalized || !transitionAt) return null;
  const time = formatMarketCountdown(transitionAt.getTime() - now.getTime());
  const template = normalized === 'OVERNIGHT'
    ? 'Pre-market in {time}'
    : normalized === 'CLOSED'
      ? 'Pre-market in {time}'
      : normalized === 'PREMARKET'
        ? 'Opens in {time}'
        : normalized === 'POSTMARKET'
          ? 'Session ends in {time}'
          : 'Closes in {time}';
  return { label: translateText(template).replace('{time}', ''), time };
}

export function getMarketStatusCountdown(status: string | null | undefined, now = new Date()): string | null {
  const parts = getMarketStatusCountdownParts(status, now);
  return parts ? `${parts.label}${parts.time}` : null;
}

/** Role-visible market phase; it listens for auth changes so guests don't depend on App's initial user render. */
export function MarketStatusBadge({ isAdmin }: { isAdmin: boolean }) {
  const applicationRuntime = useApplicationRuntime();
  const [snapshot, setSnapshot] = useState<FreedomMarketStatusResponse | null>(null);
  const [hasAuthenticatedSession, setHasAuthenticatedSession] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const nowMs = useSharedUiClock(1_000, hasAuthenticatedSession);
  const now = new Date(nowMs);
  const status = resolveEffectiveMarketStatus(snapshot?.marketStatus.status, snapshot?.updatedAt, now);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    let refreshPending = false;
    let authenticated = false;
    let hasLoaded = false;
    let authGeneration = 0;
    let activeIdentity: string | null = null;
    let transitionTimeoutId: number | undefined;

    const scheduleNextTransition = (providerStatus: string) => {
      if (transitionTimeoutId !== undefined) window.clearTimeout(transitionTimeoutId);
      const currentTime = new Date();
      const effectiveStatus = resolveEffectiveMarketStatus(providerStatus, Date.now(), currentTime);
      const transitionAt = getMarketStatusTransitionAt(effectiveStatus, currentTime);
      if (!transitionAt) {
        transitionTimeoutId = undefined;
        return;
      }
      const delay = transitionAt.getTime() - currentTime.getTime();
      transitionTimeoutId = delay > 0
        ? window.setTimeout(() => void refresh(), delay + 1000)
        : undefined;
    };

    const refresh = async () => {
      // Wait for the authenticated identity event. An eager public request here
      // races the startup auth event and used to fetch the same status twice.
      if (!active || !authenticated || document.visibilityState === 'hidden') return;
      if (inFlight) {
        refreshPending = true;
        return;
      }
      inFlight = true;
      const requestGeneration = authGeneration;
      if (!hasLoaded) setLoading(true);
      try {
        const result = await fetchFreedomMarketStatus();
        if (!isCurrentMarketStatusRequest(active, requestGeneration, authGeneration)) return;
        authenticated = true;
        hasLoaded = true;
        setHasAuthenticatedSession(true);
        setSnapshot(result);
        setMarketSessionStatusSnapshot(result.marketStatus.status, result.updatedAt);
        setFailed(false);
        scheduleNextTransition(result.marketStatus.status);
      } catch {
        if (isCurrentMarketStatusRequest(active, requestGeneration, authGeneration) && authenticated) {
          setFailed(true);
          setMarketSessionStatusUnavailable();
        }
      } finally {
        inFlight = false;
        if (active) setLoading(false);
        if (active && refreshPending) {
          refreshPending = false;
          void refresh();
        }
      }
    };

    const refreshScheduler = createMarketStatusRefreshScheduler(
      () => void refresh(),
      () => authenticated,
      {
        isVisible: () => document.visibilityState !== 'hidden',
        setInterval: (callback, intervalMs) => window.setInterval(callback, intervalMs),
        clearInterval: (intervalId) => window.clearInterval(intervalId),
        addVisibilityChangeListener: (listener) => document.addEventListener('visibilitychange', listener),
        removeVisibilityChangeListener: (listener) => document.removeEventListener('visibilitychange', listener)
      }
    );

    const handleUserChanged = (user: AuthUser | null) => {
      const nextIdentity = user
        ? `${user.role}:${user.id}`
        : null;
      // Startup can publish the same identity more than once (credential
      // validation followed by workspace hydration). Ignore those repeats.
      if (nextIdentity === activeIdentity) return;
      refreshScheduler.stop();
      activeIdentity = nextIdentity;
      authGeneration += 1;
      clearMarketSessionStatusSnapshot();
      authenticated = Boolean(user);
      if (authenticated) setMarketSessionStatusLoading();
      setHasAuthenticatedSession(authenticated);
      hasLoaded = false;
      setSnapshot(null);
      setFailed(false);

      if (!authenticated) {
        setLoading(false);
        refreshPending = false;
        return;
      }

      setLoading(true);
      refreshScheduler.start();
      void refresh();
    };
    const unsubscribeAuthUser = applicationRuntime.auth.subscribe(handleUserChanged);

    return () => {
      active = false;
      clearMarketSessionStatusSnapshot();
      refreshScheduler.dispose();
      if (transitionTimeoutId !== undefined) window.clearTimeout(transitionTimeoutId);
      unsubscribeAuthUser();
    };
  }, [applicationRuntime]);

  if (!hasAuthenticatedSession) return null;

  const countdownParts = getEffectiveMarketStatusCountdownParts(snapshot?.marketStatus.status, snapshot?.updatedAt, now);
  const countdown = countdownParts ? `${countdownParts.label}${countdownParts.time}` : null;
  const tone = getMarketStatusTone(status);
  const statusLabel = getMarketStatusDisplayLabel(
    snapshot?.marketStatus.status,
    snapshot?.updatedAt,
    isAdmin,
    now
  );
  const toneClass = tone === 'open'
    ? 'text-emerald-300'
    : tone === 'overnight'
      ? 'text-violet-200'
      : tone === 'premarket'
        ? 'text-amber-200'
        : tone === 'postmarket'
          ? 'text-sky-200'
          : tone === 'closed'
            ? 'text-slate-300'
            : 'text-slate-500';
  const dotToneClass = tone === 'open'
    ? 'bg-emerald-400 ring-emerald-400/20'
    : tone === 'overnight'
      ? 'bg-violet-300 ring-violet-300/20'
      : tone === 'premarket'
        ? 'bg-amber-300 ring-amber-300/20'
        : tone === 'postmarket'
          ? 'bg-sky-300 ring-sky-300/20'
          : tone === 'closed'
            ? 'bg-slate-400 ring-slate-400/20'
            : 'bg-slate-600 ring-slate-600/20';

  const updatedAt = snapshot
    ? new Date(snapshot.updatedAt).toLocaleTimeString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit'
    })
    : '';
  const roleLabel = getMarketStatusRoleLabel(isAdmin);
  const scheduleTooltip = snapshot?.marketStatus
    ? [
        snapshot.marketStatus.source,
        snapshot.marketStatus.code,
        snapshot.marketStatus.openTime !== null ? `open: ${snapshot.marketStatus.openTime}` : null,
        snapshot.marketStatus.closeTime !== null ? `close: ${snapshot.marketStatus.closeTime}` : null,
        snapshot.marketStatus.timezoneOffset !== null ? `offset: ${snapshot.marketStatus.timezoneOffset}` : null,
        snapshot.marketStatus.providerTime ? `provider time: ${snapshot.marketStatus.providerTime}` : null,
        ...(snapshot.marketStatus.exchanges.length > 0
          ? [snapshot.marketStatus.exchanges.map(exchange => [
              exchange.code || exchange.name,
              exchange.providerStatus,
              exchange.openTime !== null ? `open ${exchange.openTime}` : null,
              exchange.closeTime !== null ? `close ${exchange.closeTime}` : null
            ].filter(Boolean).join(' ')).join(' / ')]
          : [])
      ].filter(Boolean).join(' · ')
    : null;
  const updatedTitle = updatedAt
    ? `${translateText('Updated at')} ${updatedAt}${scheduleTooltip ? ` · ${scheduleTooltip}` : ''}${failed ? ' · ' + translateText('Refresh failed') : ''}`
    : failed
      ? translateText('Market status unavailable')
      : loading
        ? translateText('Loading market status')
        : translateText('Market status unavailable');

  return (
    <div
      class="workspace-header-status-pill inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-slate-800/90 bg-slate-950/75 px-2.5 py-1.5 shadow-sm shadow-black/10"
      role="status"
      aria-label={`${roleLabel}: ${statusLabel}${countdown ? `, ${countdown}` : ''}`}
      data-market-status-role={isAdmin ? 'admin' : 'guest'}
      title={updatedTitle}
    >
      <span
        class={`h-2 w-2 shrink-0 rounded-full ring-2 ${dotToneClass}`}
        aria-hidden="true"
      />
      <span class={`text-[11px] font-bold leading-none tracking-wide ${toneClass}`}>
        {statusLabel}
      </span>
      {countdown && (
        <span class="shrink-0 items-center rounded-md border border-slate-800 bg-slate-900/80 px-2 py-1 font-mono text-[10px] font-semibold leading-none tabular-nums text-slate-300">
          <span>{countdownParts?.label}</span> <span class="text-slate-100">{countdownParts?.time}</span>
        </span>
      )}
    </div>
  );
}
