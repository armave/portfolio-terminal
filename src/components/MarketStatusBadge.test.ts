import { readAppShellSource } from './appShell/sourceContractTestUtils';
import { readStylesheet } from '../ui/stylesheetTestUtils';
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSharedUiClockRegistry, type SharedUiClockEnvironment } from '../ui/useSharedUiClock';
import { loadRussianTranslations, setAppLanguage } from '../services/i18n';
import {
  getMarketStatusLabel,
  getMarketStatusDisplayLabel,
  getMarketStatusRoleLabel,
  getMarketStatusTone,
  formatMarketCountdown,
  getMarketStatusCountdown,
  getMarketStatusCountdownParts,
  getEffectiveMarketStatusCountdownParts,
  resolveEffectiveMarketStatus,
  getEffectiveMarketStatusCountdown,
  getCalendarMarketStatus,
  isCurrentMarketStatusRequest,
  normalizeMarketSessionStatus,
  createMarketStatusRefreshScheduler,
  type MarketStatusRefreshEnvironment
} from './MarketStatusBadge';

beforeAll(() => loadRussianTranslations());
beforeEach(() => setAppLanguage('en'));

const workspaceStyles = readStylesheet();

function createVisibilityTimerEnvironment() {
  let now = 1_000;
  let visible = true;
  let nextIntervalId = 0;
  const intervals = new Map<number, { callback: () => void; intervalMs: number }>();
  const visibilityListeners = new Set<() => void>();

  const environment: SharedUiClockEnvironment & MarketStatusRefreshEnvironment = {
    now: () => now,
    isVisible: () => visible,
    setInterval: (callback, intervalMs) => {
      const intervalId = ++nextIntervalId;
      intervals.set(intervalId, { callback, intervalMs });
      return intervalId;
    },
    clearInterval: (intervalId) => {
      intervals.delete(intervalId);
    },
    addVisibilityChangeListener: (listener) => {
      visibilityListeners.add(listener);
    },
    removeVisibilityChangeListener: (listener) => {
      visibilityListeners.delete(listener);
    }
  };

  return {
    environment,
    intervals,
    visibilityListeners,
    setNow: (value: number): void => { now = value; },
    setVisible: (value: boolean): void => {
      visible = value;
      for (const listener of [...visibilityListeners]) listener();
    },
    fireIntervals: (): void => {
      for (const interval of [...intervals.values()]) interval.callback();
    }
  };
}


describe('US-equities market status presentation', () => {
  it('centers the market status row across the full mobile workspace width', () => {
    const tabletStart = workspaceStyles.indexOf('@media (max-width: 1100px)');
    const mobileStart = workspaceStyles.indexOf('@media (max-width: 767px)', tabletStart);
    const tabletRules = tabletStart >= 0 && mobileStart > tabletStart
      ? workspaceStyles.slice(tabletStart, mobileStart)
      : '';
    const controlsRule = tabletRules.match(/\.workspace-header-controls\s*\{([^}]*)\}/s)?.[1] ?? '';
    const statusRule = tabletRules.match(/\.workspace-header-status\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(controlsRule).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(statusRule).toContain('max-width: none;');
    expect(statusRule).toContain('width: 100%;');
    expect(statusRule).toContain('justify-content: center;');
  });

  it('keeps market status and cloud sync indicators together on one horizontal row', () => {
    const sharedLayoutStart = workspaceStyles.lastIndexOf('/* Shared cross-role workspace navigation and status system.');
    const sharedLayout = sharedLayoutStart >= 0 ? workspaceStyles.slice(sharedLayoutStart) : '';
    const controlsRule = sharedLayout.match(/\.workspace-header-controls\s*\{([^}]*)\}/s)?.[1] ?? '';
    const statusRules = [...sharedLayout.matchAll(/\.workspace-header-status\s*\{([^}]*)\}/gs)]
      .map((match) => match[1]);

    expect(controlsRule).toContain('max-content');
    expect(statusRules.length).toBeGreaterThan(0);
    expect(statusRules[0]).toContain('flex-wrap: nowrap;');
    const phoneNavigationStart = sharedLayout.indexOf('/* Mobile workspace navigation:');
    const phoneNavigationStyles = phoneNavigationStart >= 0 ? sharedLayout.slice(phoneNavigationStart) : '';
    const phoneStatusRule = phoneNavigationStyles.match(/\.workspace-header-status\s*\{([^}]*)\}/s)?.[1] ?? '';
    expect(phoneStatusRule).toContain('flex-wrap: wrap;');
    expect(phoneStatusRule).toContain('width: 100%;');
  });


  it('ignores a market-status response started before an authentication transition', () => {
    const requestGeneration = 4;
    expect(isCurrentMarketStatusRequest(true, requestGeneration, requestGeneration)).toBe(true);

    // A logout or account switch increments the generation before the request resolves.
    expect(isCurrentMarketStatusRequest(true, requestGeneration, requestGeneration + 1)).toBe(false);
    expect(isCurrentMarketStatusRequest(false, requestGeneration, requestGeneration)).toBe(false);
  });

  it('invalidates in-flight responses and clears the previous snapshot when the account changes', () => {
    const source = readFileSync(new URL('./MarketStatusBadge.tsx', import.meta.url), 'utf8');

    expect(source).toContain('const requestGeneration = authGeneration;');
    expect(source).toContain('if (!isCurrentMarketStatusRequest(active, requestGeneration, authGeneration)) return;');
    expect(source).toContain('authGeneration += 1;');
    expect(source).toContain('hasLoaded = false;');
    expect(source).toContain('setSnapshot(null);');
  });


  it('deduplicates repeated auth-state notifications and waits for identity before fetching', () => {
    const source = readFileSync(new URL('./MarketStatusBadge.tsx', import.meta.url), 'utf8');

    expect(source).toContain('let activeIdentity: string | null = null;');
    expect(source).toContain('if (nextIdentity === activeIdentity) return;');
    expect(source).toContain('if (!active || !authenticated || document.visibilityState === \'hidden\') return;');
    expect(source).toContain('applicationRuntime.auth.subscribe(handleUserChanged)');
    expect(source).toContain('}, [applicationRuntime]);');
    expect(source).not.toContain('}, [snapshot?.marketStatus.status, status]);');
    expect(source).not.toContain('    void refresh();\n    const intervalId');
  });

  it('uses different labels for administrator and guest workspaces', () => {
    expect(getMarketStatusRoleLabel(true)).toBe('Portfolio market');
    expect(getMarketStatusRoleLabel(false)).toBe('Your market');
  });

  it('uses compact administrator labels and descriptive guest market-session labels', () => {
    expect(getMarketStatusLabel('PREMARKET', true)).toBe('Pre-market');
    expect(getMarketStatusLabel('PREMARKET', false)).toBe('Pre-market session');
    expect(getMarketStatusLabel('MARKET', true)).toBe('Market open');
    expect(getMarketStatusLabel('MARKET', false)).toBe('Regular session');
    expect(getMarketStatusLabel('POSTMARKET', true)).toBe('Postmarket');
    expect(getMarketStatusLabel('POSTMARKET', false)).toBe('After-hours trading');
    expect(getMarketStatusLabel('CLOSED', true)).toBe('Closed');
    expect(getMarketStatusLabel('CLOSED', false)).toBe('Market closed');
    expect(getMarketStatusLabel('MIXED', true)).toBe('Mixed status');
    expect(getMarketStatusLabel('MIXED', false)).toBe('Exchanges differ');
    expect(getMarketStatusLabel('UNKNOWN', true)).toBe('Unavailable');
    expect(getMarketStatusLabel('UNKNOWN', false)).toBe('Status unavailable');
  });

  it('shows the New York calendar phase while the first TradeNet status request is pending', () => {
    const now = new Date('2026-11-02T13:00:00.000Z'); // 08:00 New York time
    expect(getMarketStatusDisplayLabel(null, undefined, true, now)).toBe('Pre-market');
    expect(getMarketStatusDisplayLabel(null, undefined, false, now)).toBe('Pre-market session');
  });

  it.each([
    ['PREV', 'PREMARKET', 'Pre-market'],
    ['PRE', 'PREMARKET', 'Pre-market'],
    ['PREPRE', 'PREMARKET', 'Pre-market'],
    ['PRE-MARKET', 'PREMARKET', 'Pre-market'],
    ['OPEN', 'MARKET', 'Market open'],
    ['REGULAR', 'MARKET', 'Market open'],
    ['POST', 'POSTMARKET', 'Postmarket'],
    ['POSTPOST', 'POSTMARKET', 'Postmarket'],
    ['POST-MARKET', 'POSTMARKET', 'Postmarket'],
    ['CLOSE', 'CLOSED', 'Closed'],
    ['CLOSED', 'CLOSED', 'Closed']
  ])('normalizes provider state %s to %s', (providerValue, expectedState, expectedLabel) => {
    expect(normalizeMarketSessionStatus(providerValue)).toBe(expectedState);
    expect(getMarketStatusLabel(providerValue)).toBe(expectedLabel);
  });

  it('does not display unknown provider codes as if they were a supported market phase', () => {
    expect(normalizeMarketSessionStatus('PREV_UNKNOWN')).toBeNull();
    expect(getMarketStatusLabel('PREV_UNKNOWN')).toBe('Unavailable');
    expect(getMarketStatusTone('PREV_UNKNOWN')).toBe('unknown');
  });

  it('uses distinct tones for premarket, regular market, overnight, postmarket, and closed', () => {
    expect(getMarketStatusTone('PREMARKET')).toBe('premarket');
    expect(getMarketStatusTone('MARKET')).toBe('open');
    expect(getMarketStatusTone('OVERNIGHT')).toBe('overnight');
    expect(getMarketStatusTone('POSTMARKET')).toBe('postmarket');
    const source = readFileSync(new URL('./MarketStatusBadge.tsx', import.meta.url), 'utf8');
    expect(source).toContain("? 'text-violet-200'");
    expect(source).toContain("? 'bg-violet-300 ring-violet-300/20'");
    expect(getMarketStatusTone('CLOSED')).toBe('closed');
  });

  it('uses the overnight calendar when TradeNet still reports CLOSED without overriding other fresh provider phases', () => {
    const premarket = new Date('2026-11-02T13:00:00.000Z'); // 08:00 New York time
    expect(getCalendarMarketStatus(premarket)).toBe('PREMARKET');
    expect(resolveEffectiveMarketStatus('CLOSED', premarket.getTime(), premarket)).toBe('CLOSED');
    expect(resolveEffectiveMarketStatus('MARKET', premarket.getTime(), premarket)).toBe('MARKET');

    const overnightWindow = new Date('2026-12-07T02:00:00.000Z'); // 21:00 New York time
    expect(getCalendarMarketStatus(overnightWindow)).toBe('OVERNIGHT');
    expect(resolveEffectiveMarketStatus('CLOSED', overnightWindow.getTime(), overnightWindow)).toBe('OVERNIGHT');
    expect(resolveEffectiveMarketStatus('OVERNIGHT', overnightWindow.getTime(), overnightWindow)).toBe('OVERNIGHT');
    expect(resolveEffectiveMarketStatus('MARKET', overnightWindow.getTime(), overnightWindow)).toBe('MARKET');
    expect(resolveEffectiveMarketStatus('MIXED', overnightWindow.getTime(), overnightWindow)).toBe('MIXED');

    const overnightEnd = new Date('2026-12-07T08:59:00.000Z'); // 03:59 New York time
    expect(getCalendarMarketStatus(overnightEnd)).toBe('OVERNIGHT');
    const premarketStart = new Date('2026-12-07T09:00:00.000Z'); // 04:00 New York time
    expect(getCalendarMarketStatus(premarketStart)).toBe('PREMARKET');

    const maintenancePause = new Date('2026-12-07T01:59:00.000Z'); // 20:59 New York time
    expect(resolveEffectiveMarketStatus('CLOSED', maintenancePause.getTime(), maintenancePause)).toBe('CLOSED');
  });

  it('recognizes an explicit overnight provider phase and exposes role-specific labels', () => {
    expect(normalizeMarketSessionStatus('OVERNIGHT')).toBe('OVERNIGHT');
    expect(normalizeMarketSessionStatus('OVERNIGHT SESSION')).toBe('OVERNIGHT');
    expect(getMarketStatusLabel('OVERNIGHT', true)).toBe('Overnight');
    expect(getMarketStatusLabel('OVERNIGHT', false)).toBe('Overnight trading session');
    expect(getMarketStatusTone('OVERNIGHT')).toBe('overnight');
  });

  it('falls back to the New York calendar only when broker status is absent, stale, or implausibly future-dated', () => {
    const now = new Date('2026-11-02T15:00:00.000Z');
    expect(resolveEffectiveMarketStatus(null, null, now)).toBe('MARKET');
    expect(resolveEffectiveMarketStatus('CLOSED', now.getTime() - 16 * 60_000, now)).toBe('MARKET');
    expect(resolveEffectiveMarketStatus('CLOSED', now.getTime() + 2 * 60_000, now)).toBe('MARKET');
    // A fresh provider observation stays authoritative even if it disagrees with the calendar.
    expect(resolveEffectiveMarketStatus('CLOSED', now.getTime() - 5 * 60_000, now)).toBe('CLOSED');
  });

  it('keeps a MIXED exchange status visible and suppresses a misleading single-market countdown', () => {
    const now = new Date('2026-11-02T15:00:00.000Z');
    expect(normalizeMarketSessionStatus('MIXED')).toBe('MIXED');
    expect(getMarketStatusLabel('MIXED')).toBe('Mixed status');
    expect(getMarketStatusLabel('MIXED', false)).toBe('Exchanges differ');
    expect(getEffectiveMarketStatusCountdown('MIXED', now.getTime(), now)).toBeNull();
    expect(getEffectiveMarketStatusCountdown('CLOSED', now.getTime(), now)).toBeNull();
    expect(getEffectiveMarketStatusCountdown('MARKET', now.getTime(), now)).toBe(getMarketStatusCountdown('MARKET', now));
    expect(getMarketStatusTone('MIXED')).toBe('unknown');
    const source = readFileSync(new URL('./MarketStatusBadge.tsx', import.meta.url), 'utf8');
    expect(source).toContain('snapshot.marketStatus.exchanges.map');
    expect(source).toContain('exchange.openTime');
    expect(source).toContain('exchange.closeTime');
  });

  it('shows the next transition and includes days for waits longer than 24 hours', () => {
    expect(getMarketStatusCountdown('CLOSED', new Date('2026-11-02T07:00:00.000Z')))
      .toBe('Pre-market in 2h');
    expect(getMarketStatusCountdown('PRE', new Date('2026-11-02T13:00:00.000Z')))
      .toBe('Opens in 1h 30m');
    expect(getMarketStatusCountdown('MARKET', new Date('2026-11-02T14:30:00.000Z')))
      .toBe('Closes in 6h 30m');
    expect(getMarketStatusCountdown('POST', new Date('2026-11-02T22:00:00.000Z')))
      .toBe('Session ends in 3h');
    expect(getMarketStatusCountdown('CLOSED', new Date('2026-12-07T01:30:00.000Z')))
      .toBe('Pre-market in 7h 30m');
    expect(getMarketStatusCountdown('CLOSED', new Date('2026-11-06T22:00:00.000Z')))
      .toBe('Pre-market in 2d 11h');
    expect(getMarketStatusCountdown('UNKNOWN', new Date('2026-11-02T13:00:00.000Z'))).toBeNull();
  });

  it('uses the conservative New York calendar fallback for stale provider status', () => {
    const now = new Date('2026-11-02T09:00:00.000Z');
    const effectiveStatus = resolveEffectiveMarketStatus('CLOSED', now.getTime() - 16 * 60_000, now);
    expect(effectiveStatus).toBe('PREMARKET');
    expect(getMarketStatusCountdown(effectiveStatus, now)).toBe('Opens in 5h 30m');

    const overnightWindow = new Date('2026-12-07T02:00:00.000Z');
    expect(resolveEffectiveMarketStatus(null, null, overnightWindow)).toBe('OVERNIGHT');
    expect(resolveEffectiveMarketStatus('CLOSED', overnightWindow.getTime() - 16 * 60_000, overnightWindow)).toBe('OVERNIGHT');
  });

  it('ends the overnight countdown at the 04:00 New York premarket transition', () => {
    const overnightWindow = new Date('2026-12-07T02:00:00.000Z'); // 21:00 New York time
    expect(getMarketStatusCountdown('OVERNIGHT', overnightWindow)).toBe('Pre-market in 7h');
    expect(getMarketStatusCountdownParts('OVERNIGHT', overnightWindow)).toEqual({
      label: 'Pre-market in ',
      time: '7h'
    });
    expect(getEffectiveMarketStatusCountdownParts('CLOSED', overnightWindow.getTime(), overnightWindow)).toEqual({
      label: 'Pre-market in ',
      time: '7h'
    });
  });

  it('formats countdowns in minutes, hours, and day-aware durations', () => {
    expect(formatMarketCountdown(45 * 60_000)).toBe('45m');
    expect(formatMarketCountdown((60 + 30) * 60_000)).toBe('1h 30m');
    expect(formatMarketCountdown(24 * 60 * 60_000)).toBe('24h');
    expect(formatMarketCountdown((24 * 60 + 20) * 60_000)).toBe('1d');
    expect(formatMarketCountdown(25 * 60 * 60_000 + 20 * 60_000)).toBe('1d 1h');
    expect(formatMarketCountdown(49 * 60 * 60_000 + 59 * 60_000)).toBe('2d 1h');
  });

  it('separates the countdown label from its time value for brighter time styling', () => {
    const now = new Date('2026-11-07T22:00:00.000Z');
    expect(getMarketStatusCountdownParts('CLOSED', now)).toEqual({
      label: 'Pre-market in ',
      time: '1d 11h'
    });
    expect(getEffectiveMarketStatusCountdownParts('CLOSED', now.getTime(), now)).toEqual({
      label: 'Pre-market in ',
      time: '1d 11h'
    });
    expect(getMarketStatusCountdownParts('POST', new Date('2026-11-02T22:00:00.000Z'))).toEqual({
      label: 'Session ends in ',
      time: '3h'
    });
    const source = readFileSync(new URL('./MarketStatusBadge.tsx', import.meta.url), 'utf8');
    expect(source).toContain('text-slate-100');
    expect(source).toContain('{countdownParts?.time}');
  });

  it('localizes countdown labels and duration units in Russian', () => {
    setAppLanguage('ru');
    expect(getMarketStatusCountdown('CLOSED', new Date('2026-11-06T22:00:00.000Z')))
      .toBe('До премаркета: 2 дн 11 ч');
    expect(getMarketStatusCountdown('PRE', new Date('2026-11-02T13:00:00.000Z')))
      .toBe('До открытия: 1 ч 30 мин');
    expect(getMarketStatusCountdown('MARKET', new Date('2026-11-02T14:30:00.000Z')))
      .toBe('До закрытия: 6 ч 30 мин');
    expect(getMarketStatusCountdown('POST', new Date('2026-11-02T22:00:00.000Z')))
      .toBe('До конца сессии: 3 ч');
    expect(getMarketStatusLabel('OVERNIGHT', true)).toBe('Ночная сессия');
    expect(getMarketStatusCountdown('OVERNIGHT', new Date('2026-12-07T02:00:00.000Z')))
      .toBe('До премаркета: 7 ч');
    expect(getMarketStatusCountdown('CLOSED', new Date('2026-12-07T01:30:00.000Z')))
      .toBe('До премаркета: 7 ч 30 мин');
  });

  it('does not mount a duplicate status badge inside the Balance desk', () => {
    const source = readFileSync(new URL('./CashCushionDesk.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain('MarketStatusBadge');
    expect(source).not.toContain('useState<AuthUser | null>(null)');
  });

  it('keeps the status badge in the shared header without gating it on currentUser state', () => {
    const appSource = readAppShellSource();
    expect(appSource).toContain('<MarketStatusBadge isAdmin={permissions.isAdmin} />');
    expect(appSource).not.toContain('{currentUser && <MarketStatusBadge');
    expect(appSource).not.toContain('{permissions.isAdmin && <MarketStatusBadge');
  });

  it('centers the market-status container on phone layouts', () => {
    const styles = readStylesheet();
    const phoneStyles = styles.slice(styles.lastIndexOf('@media (max-width: 639px)'));
    expect(phoneStyles).toMatch(/\.workspace-header-status\s*\{[^}]*justify-content:\s*center;/);
  });
  it('pauses countdown ticks while hidden and resumes them through the shared UI clock', () => {
    const fixture = createVisibilityTimerEnvironment();
    const registry = createSharedUiClockRegistry(fixture.environment);
    const ticks: number[] = [];
    const source = readFileSync(new URL('./MarketStatusBadge.tsx', import.meta.url), 'utf8');
    expect(source).toContain('useSharedUiClock(1_000, hasAuthenticatedSession)');
    expect(source).toContain('const now = new Date(nowMs);');

    const unsubscribe = registry.subscribe(1_000, (value) => ticks.push(value));
    expect(fixture.intervals.size).toBe(1);
    const queuedTick = [...fixture.intervals.values()][0].callback;

    fixture.setVisible(false);
    expect(fixture.intervals.size).toBe(0);
    fixture.setNow(2_000);
    queuedTick();
    fixture.fireIntervals();
    expect(ticks).toEqual([]);

    fixture.setVisible(true);
    expect(ticks).toEqual([2_000]);
    expect(fixture.intervals.size).toBe(1);
    fixture.setNow(3_000);
    fixture.fireIntervals();
    expect(ticks).toEqual([2_000, 3_000]);

    unsubscribe();
    expect(fixture.intervals.size).toBe(0);
    expect(fixture.visibilityListeners.size).toBe(0);
  });

  it('clears the periodic market-status interval while hidden and refreshes/re-arms when visible', () => {
    const fixture = createVisibilityTimerEnvironment();
    let authenticated = true;
    let refreshCount = 0;
    const scheduler = createMarketStatusRefreshScheduler(
      () => { refreshCount += 1; },
      () => authenticated,
      fixture.environment
    );

    scheduler.start();
    expect(fixture.intervals.size).toBe(1);
    expect([...fixture.intervals.values()].map((interval) => interval.intervalMs)).toEqual([5 * 60 * 1_000]);
    fixture.fireIntervals();
    expect(refreshCount).toBe(1);

    fixture.setVisible(false);
    expect(fixture.intervals.size).toBe(0);
    expect(refreshCount).toBe(1);

    fixture.setVisible(true);
    expect(fixture.intervals.size).toBe(1);
    expect(refreshCount).toBe(2);
    fixture.fireIntervals();
    expect(refreshCount).toBe(3);

    scheduler.dispose();
    expect(fixture.intervals.size).toBe(0);
    expect(fixture.visibilityListeners.size).toBe(0);
  });

  it('does not leak refresh intervals after sign-out or component unmount', () => {
    const fixture = createVisibilityTimerEnvironment();
    let authenticated = true;
    let refreshCount = 0;
    const scheduler = createMarketStatusRefreshScheduler(
      () => { refreshCount += 1; },
      () => authenticated,
      fixture.environment
    );
    const source = readFileSync(new URL('./MarketStatusBadge.tsx', import.meta.url), 'utf8');

    scheduler.start();
    expect(fixture.intervals.size).toBe(1);
    authenticated = false;
    scheduler.stop();
    expect(fixture.intervals.size).toBe(0);

    fixture.setVisible(false);
    fixture.setVisible(true);
    expect(fixture.intervals.size).toBe(0);
    expect(refreshCount).toBe(0);

    authenticated = true;
    scheduler.start();
    expect(fixture.intervals.size).toBe(1);
    scheduler.dispose();
    expect(fixture.intervals.size).toBe(0);
    expect(fixture.visibilityListeners.size).toBe(0);
    fixture.setVisible(false);
    fixture.setVisible(true);
    expect(fixture.intervals.size).toBe(0);

    expect(source).toContain('refreshScheduler.stop();');
    expect(source).toContain('refreshScheduler.start();');
    expect(source).toContain('refreshScheduler.dispose();');
  });

});
