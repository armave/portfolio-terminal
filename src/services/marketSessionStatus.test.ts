import { afterEach, describe, expect, it } from 'vitest';
import {
  clearMarketSessionStatusSnapshot,
  getMarketDataSessionResolution,
  getMarketDepthAvailability,
  getQuoteStreamPauseResolution,
  isMarketDepthDisabled,
  isMarketDataSessionClosed,
  setMarketSessionStatusLoading,
  setMarketSessionStatusSnapshot,
  setMarketSessionStatusUnavailable,
  subscribeMarketSessionStatus
} from './marketSessionStatus';

describe('shared market-session source selection', () => {
  it('keeps unknown market status distinct without disabling the read-only probe', () => {
    const now = new Date('2026-12-07T15:00:00.000Z').getTime();
    expect(getMarketDepthAvailability(now)).toBe('checking');
    expect(isMarketDepthDisabled(getMarketDepthAvailability(now))).toBe(false);

    setMarketSessionStatusLoading();
    expect(getMarketDepthAvailability(now)).toBe('checking');
    expect(isMarketDepthDisabled(getMarketDepthAvailability(now))).toBe(false);

    setMarketSessionStatusSnapshot('MARKET', now);
    expect(getMarketDepthAvailability(now)).toBe('available');

    setMarketSessionStatusUnavailable();
    expect(getMarketDepthAvailability(now)).toBe('unavailable');
    expect(isMarketDepthDisabled(getMarketDepthAvailability(now))).toBe(false);
  });

  it('enables fresh open and mixed phases, but disables confirmed closed and stale phases', () => {
    const openNow = new Date('2026-12-07T15:00:00.000Z').getTime();
    setMarketSessionStatusSnapshot('PREMARKET', openNow);
    expect(getMarketDepthAvailability(openNow)).toBe('available');
    setMarketSessionStatusSnapshot('MIXED', openNow);
    expect(getMarketDepthAvailability(openNow)).toBe('available');

    const closedNow = new Date('2026-12-12T16:00:00.000Z').getTime();
    setMarketSessionStatusSnapshot('CLOSED', closedNow);
    expect(getMarketDepthAvailability(closedNow)).toBe('closed');
    expect(getMarketDepthAvailability(closedNow + 16 * 60 * 1000)).toBe('unavailable');
  });

  it('preserves the documented overnight depth probe without changing quote-refresh calendar resolution', () => {
    const overnightNow = new Date('2026-12-07T02:30:00.000Z').getTime();
    setMarketSessionStatusSnapshot('CLOSED', overnightNow);
    expect(getMarketDepthAvailability(overnightNow)).toBe('available');

    setMarketSessionStatusSnapshot('OVERNIGHT', overnightNow);
    expect(getMarketDepthAvailability(overnightNow)).toBe('available');
    expect(getMarketDataSessionResolution(overnightNow)).toMatchObject({
      session: 'OVERNIGHT',
      source: 'calendar',
      providerStatusFresh: false
    });
  });

  it('uses the New York calendar only to disable unverified status during closed hours', () => {
    const premarket = new Date('2026-12-07T09:00:00.000Z').getTime();
    clearMarketSessionStatusSnapshot();
    expect(getMarketDepthAvailability(premarket)).toBe('checking');
    expect(isMarketDepthDisabled(getMarketDepthAvailability(premarket))).toBe(false);

    setMarketSessionStatusUnavailable();
    expect(getMarketDepthAvailability(premarket)).toBe('unavailable');
    expect(isMarketDepthDisabled(getMarketDepthAvailability(premarket))).toBe(false);

    const closed = new Date('2026-12-12T16:00:00.000Z').getTime();
    clearMarketSessionStatusSnapshot();
    expect(getMarketDepthAvailability(closed)).toBe('closed');
    expect(isMarketDepthDisabled(getMarketDepthAvailability(closed))).toBe(true);

    setMarketSessionStatusUnavailable();
    expect(getMarketDepthAvailability(closed)).toBe('closed');
    expect(isMarketDepthDisabled(getMarketDepthAvailability(closed))).toBe(true);
  });

  it('disables the depth action only for confirmed market closure', () => {
    expect(isMarketDepthDisabled('closed')).toBe(true);
    expect(isMarketDepthDisabled('available')).toBe(false);
    expect(isMarketDepthDisabled('checking')).toBe(false);
    expect(isMarketDepthDisabled('unavailable')).toBe(false);
  });

  it('notifies mounted depth controls when market-status lifecycle changes', () => {
    let notifications = 0;
    const unsubscribe = subscribeMarketSessionStatus(() => { notifications += 1; });
    setMarketSessionStatusLoading();
    setMarketSessionStatusSnapshot('MARKET', Date.now());
    setMarketSessionStatusUnavailable();
    unsubscribe();
    expect(notifications).toBe(3);
  });
  afterEach(() => clearMarketSessionStatusSnapshot());

  it('lets a fresh provider-open phase override a locally closed interval', () => {
    const now = new Date('2026-11-07T02:00:00.000Z').getTime();
    setMarketSessionStatusSnapshot('MARKET', now);

    expect(getMarketDataSessionResolution(now)).toMatchObject({
      session: 'REGULAR',
      source: 'provider',
      providerStatusFresh: true
    });
    expect(isMarketDataSessionClosed(now)).toBe(false);
    expect(getQuoteStreamPauseResolution(now).paused).toBe(false);
  });

  it('never treats mixed exchange status as a fully closed market', () => {
    const now = new Date('2026-11-07T02:00:00.000Z').getTime();
    setMarketSessionStatusSnapshot('MIXED', now);

    expect(getMarketDataSessionResolution(now)).toMatchObject({
      session: 'MIXED',
      source: 'provider'
    });
    expect(isMarketDataSessionClosed(now)).toBe(false);
  });

  it('lets a fresh provider-closed phase override the local overnight refresh window', () => {
    const now = new Date('2026-12-07T02:30:00.000Z').getTime();
    setMarketSessionStatusSnapshot('CLOSED', now);

    expect(getMarketDataSessionResolution(now)).toMatchObject({
      session: 'CLOSED',
      source: 'provider'
    });
    expect(getQuoteStreamPauseResolution(now)).toMatchObject({
      paused: true,
      retryAt: now + 5 * 60 * 1000,
      reason: 'provider-closed'
    });
  });

  it('falls back to the local quote-refresh calendar when provider status is stale', () => {
    const now = new Date('2026-12-07T02:30:00.000Z').getTime();
    setMarketSessionStatusSnapshot('CLOSED', now - 16 * 60 * 1000);

    expect(getMarketDataSessionResolution(now)).toMatchObject({
      session: 'OVERNIGHT',
      source: 'calendar',
      providerStatusFresh: false
    });
    expect(isMarketDataSessionClosed(now)).toBe(false);
  });

  it('pauses on conservative local closure and schedules the next quote window, not the display countdown', () => {
    const now = new Date('2026-12-07T01:30:00.000Z').getTime();
    const result = getQuoteStreamPauseResolution(now);

    expect(result.paused).toBe(true);
    expect(result.retryAt).toBe(new Date('2026-12-07T02:00:00.000Z').getTime());
    expect(result.reason).toBe('calendar-closed');
  });

  it('uses local status when no provider snapshot is available', () => {
    const now = new Date('2026-12-12T16:00:00.000Z').getTime();
    expect(getMarketDataSessionResolution(now)).toMatchObject({
      session: 'CLOSED',
      source: 'calendar',
      providerStatusFresh: false
    });
  });
});
