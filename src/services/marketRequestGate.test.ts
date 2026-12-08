import { describe, expect, it, vi } from 'vitest';
import {
  getUsEquityMarketSession,
  getUsEquityMarketSessionKey,
  getUsEquityNextTransitionAt,
  getUsEquityNextQuoteRefreshAt
} from './marketSession';
import {
  createMarketRequestGate,
  runMarketDataRequest,
  setMarketRequestSessionForTests
} from './marketRequestGate';
import {
  clearMarketSessionStatusSnapshot,
  setMarketSessionStatusSnapshot
} from './marketSessionStatus';

describe('US equity market session', () => {
  it('distinguishes premarket, regular, postmarket and fully closed time in New York', () => {
    expect(getUsEquityMarketSession(new Date('2026-10-30T12:00:00.000Z'))).toBe('PRE');
    expect(getUsEquityMarketSession(new Date('2026-10-30T13:30:00.000Z'))).toBe('REGULAR');
    expect(getUsEquityMarketSession(new Date('2026-10-30T20:00:00.000Z'))).toBe('POST');
    expect(getUsEquityMarketSession(new Date('2026-10-31T02:00:00.000Z'))).toBe('CLOSED');
    expect(getUsEquityMarketSession(new Date('2026-10-30T00:00:00.000Z'))).toBe('CLOSED');
  });

  it('activates the overnight phase at 21:00 ET on December 6, 2026 and keeps the daily pause closed', () => {
    expect(getUsEquityMarketSession(new Date('2026-12-07T01:59:00.000Z'))).toBe('CLOSED');
    expect(getUsEquityMarketSession(new Date('2026-12-07T02:00:00.000Z'))).toBe('OVERNIGHT');
    expect(getUsEquityMarketSession(new Date('2026-12-07T08:59:00.000Z'))).toBe('OVERNIGHT');
    expect(getUsEquityMarketSession(new Date('2026-12-07T09:00:00.000Z'))).toBe('PRE');
    expect(getUsEquityMarketSession(new Date('2026-12-08T01:00:00.000Z'))).toBe('CLOSED');
    expect(getUsEquityMarketSession(new Date('2026-12-08T02:00:00.000Z'))).toBe('OVERNIGHT');
    expect(getUsEquityMarketSession(new Date('2026-12-12T02:00:00.000Z'))).toBe('CLOSED');
  });

  it('does not start an overnight session for a holiday trade date, but resumes for the next valid date', () => {
    expect(getUsEquityMarketSession(new Date('2027-01-18T02:00:00.000Z'))).toBe('CLOSED');
    expect(getUsEquityMarketSession(new Date('2027-01-19T02:00:00.000Z'))).toBe('OVERNIGHT');
  });

  it('recognizes full holidays and recognized early closes', () => {
    expect(getUsEquityMarketSession(new Date('2026-11-26T16:00:00.000Z'))).toBe('CLOSED');
    expect(getUsEquityMarketSession(new Date('2026-11-27T18:00:00.000Z'))).toBe('POST');
    expect(getUsEquityMarketSession(new Date('2026-11-27T22:30:00.000Z'))).toBe('CLOSED');
    expect(getUsEquityMarketSession(new Date('2027-07-02T18:00:00.000Z'))).toBe('POST');
  });

  it('assigns the overnight phase to the following trading date', () => {
    expect(getUsEquityMarketSessionKey(new Date('2026-12-07T02:00:00.000Z'))).toBe('2026-12-07:OVERNIGHT');
    expect(getUsEquityMarketSessionKey(new Date('2026-12-07T08:00:00.000Z'))).toBe('2026-12-07:OVERNIGHT');
    expect(getUsEquityMarketSessionKey(new Date('2026-12-07T09:00:00.000Z'))).toBe('2026-12-07:PRE');
    expect(getUsEquityMarketSessionKey(new Date('2026-12-08T01:30:00.000Z'))).toBe('2026-12-08:CLOSED');
  });

  it('finds the next quote-refresh window without changing the closed-status countdown', () => {
    expect(getUsEquityNextQuoteRefreshAt(new Date('2026-12-07T01:30:00.000Z')))
      .toEqual(new Date('2026-12-07T02:00:00.000Z'));
    expect(getUsEquityNextQuoteRefreshAt(new Date('2026-12-12T16:00:00.000Z')))
      .toEqual(new Date('2026-12-14T02:00:00.000Z'));
    expect(getUsEquityNextQuoteRefreshAt(new Date('2027-01-18T15:00:00.000Z')))
      .toEqual(new Date('2027-01-19T02:00:00.000Z'));
  });

  it('uses one closed-session identity from Friday night through the next premarket', () => {
    expect(getUsEquityMarketSessionKey(new Date('2026-10-31T02:00:00.000Z'))).toBe('2026-11-02:CLOSED');
    expect(getUsEquityMarketSessionKey(new Date('2026-10-31T15:00:00.000Z'))).toBe('2026-11-02:CLOSED');
    expect(getUsEquityMarketSessionKey(new Date('2026-11-02T07:00:00.000Z'))).toBe('2026-11-02:CLOSED');
    expect(getUsEquityMarketSessionKey(new Date('2026-11-02T09:00:00.000Z'))).toBe('2026-11-02:PRE');
  });

  it('calculates the next phase transition in New York time across normal and early-close sessions', () => {
    expect(getUsEquityNextTransitionAt('CLOSED', new Date('2026-11-02T07:00:00.000Z')))
      .toEqual(new Date('2026-11-02T09:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('CLOSED', new Date('2026-12-07T01:30:00.000Z')))
      .toEqual(new Date('2026-12-07T09:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('OVERNIGHT', new Date('2026-12-07T03:00:00.000Z')))
      .toEqual(new Date('2026-12-07T09:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('CLOSED', new Date('2026-12-13T19:00:00.000Z')))
      .toEqual(new Date('2026-12-14T09:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('CLOSED', new Date('2027-01-18T01:00:00.000Z')))
      .toEqual(new Date('2027-01-19T09:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('PRE', new Date('2026-11-02T13:00:00.000Z')))
      .toEqual(new Date('2026-11-02T14:30:00.000Z'));
    expect(getUsEquityNextTransitionAt('PRE', new Date('2026-10-30T12:00:00.000Z')))
      .toEqual(new Date('2026-10-30T13:30:00.000Z'));
    expect(getUsEquityNextTransitionAt('REGULAR', new Date('2026-11-02T14:30:00.000Z')))
      .toEqual(new Date('2026-11-02T21:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('POST', new Date('2026-11-02T22:00:00.000Z')))
      .toEqual(new Date('2026-11-03T01:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('REGULAR', new Date('2026-11-27T15:00:00.000Z')))
      .toEqual(new Date('2026-11-27T18:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('POST', new Date('2026-11-27T19:00:00.000Z')))
      .toEqual(new Date('2026-11-27T22:00:00.000Z'));
  });

  it('skips weekends and holidays when finding the next premarket', () => {
    expect(getUsEquityNextTransitionAt('CLOSED', new Date('2026-11-06T22:00:00.000Z')))
      .toEqual(new Date('2026-11-09T09:00:00.000Z'));
    expect(getUsEquityNextTransitionAt('CLOSED', new Date('2026-11-26T15:00:00.000Z')))
      .toEqual(new Date('2026-11-27T09:00:00.000Z'));
  });
});

describe('successful market request deduplication while closed', () => {
  const closed = { getSession: () => 'CLOSED' as const, getSessionKey: () => '2026-10-31:CLOSED' };

  it('reuses only exact successful requests and allows different symbols/endpoints', async () => {
    const gate = createMarketRequestGate(closed);
    const aapl = vi.fn(async () => ({ analystTarget: 200 }));
    const msft = vi.fn(async () => ({ price: 450 }));
    await expect(gate('deep-data:AAPL', aapl)).resolves.toEqual({ analystTarget: 200 });
    await expect(gate('deep-data:AAPL', aapl)).resolves.toEqual({ analystTarget: 200 });
    await expect(gate('quote:MSFT', msft)).resolves.toEqual({ price: 450 });
    expect(aapl).toHaveBeenCalledTimes(1);
    expect(msft).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent identical requests and retains their successful result', async () => {
    const gate = createMarketRequestGate(closed);
    let release!: (value: { analystTarget: number }) => void;
    const request = vi.fn(() => new Promise<{ analystTarget: number }>(resolve => { release = resolve; }));
    const first = gate('deep-data:AAPL', request);
    const second = gate('deep-data:AAPL', request);
    release({ analystTarget: 205 });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { analystTarget: 205 }, { analystTarget: 205 }
    ]);
    await expect(gate('deep-data:AAPL', request)).resolves.toEqual({ analystTarget: 205 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not cache request failures or provider error payloads', async () => {
    const gate = createMarketRequestGate(closed);
    const rejected = vi.fn()
      .mockRejectedValueOnce(new Error('temporary network failure'))
      .mockResolvedValueOnce({ analystTarget: 210 });
    await expect(gate('deep-data:AAPL', rejected)).rejects.toThrow('temporary network failure');
    await expect(gate('deep-data:AAPL', rejected)).resolves.toEqual({ analystTarget: 210 });
    await expect(gate('deep-data:AAPL', rejected)).resolves.toEqual({ analystTarget: 210 });
    expect(rejected).toHaveBeenCalledTimes(2);

    const providerError = vi.fn(async () => ({ symbol: 'BAD', error: 'Yahoo unavailable' }));
    await gate('deep-data:BAD', providerError);
    await gate('deep-data:BAD', providerError);
    expect(providerError).toHaveBeenCalledTimes(2);
  });

  it('expires successful results when the closed session changes', async () => {
    let sessionKey = '2026-10-31:CLOSED';
    const gate = createMarketRequestGate({
      getSession: () => 'CLOSED',
      getSessionKey: () => sessionKey
    });
    const request = vi.fn(async () => ({ analystTarget: 220 }));
    await gate('deep-data:AAPL', request);
    await gate('deep-data:AAPL', request);
    sessionKey = '2026-11-02:CLOSED';
    await gate('deep-data:AAPL', request);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('uses fresh provider phases to override local closed and overnight request gating', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-07T02:00:00.000Z'));
      setMarketSessionStatusSnapshot('MIXED', Date.now());
      const mixedGate = createMarketRequestGate();
      const mixedRequest = vi.fn(async () => ({ price: 100 }));
      await mixedGate('quote:AAPL', mixedRequest);
      await mixedGate('quote:AAPL', mixedRequest);
      expect(mixedRequest).toHaveBeenCalledTimes(2);

      vi.setSystemTime(new Date('2026-12-07T02:30:00.000Z'));
      setMarketSessionStatusSnapshot('CLOSED', Date.now());
      const providerClosedGate = createMarketRequestGate();
      const closedRequest = vi.fn(async () => ({ price: 101 }));
      await providerClosedGate('quote:AAPL', closedRequest);
      await providerClosedGate('quote:AAPL', closedRequest);
      expect(closedRequest).toHaveBeenCalledTimes(1);

      setMarketSessionStatusSnapshot('CLOSED', Date.now() - 16 * 60 * 1000);
      const staleProviderGate = createMarketRequestGate();
      const overnightRequest = vi.fn(async () => ({ price: 102 }));
      await staleProviderGate('quote:AAPL', overnightRequest);
      await staleProviderGate('quote:AAPL', overnightRequest);
      expect(overnightRequest).toHaveBeenCalledTimes(2);
    } finally {
      clearMarketSessionStatusSnapshot();
      vi.useRealTimers();
    }
  });

  it('uses provider status in the shared runMarketDataRequest entry point', async () => {
    vi.useFakeTimers();
    try {
      setMarketRequestSessionForTests(null);
      vi.setSystemTime(new Date('2026-11-07T02:00:00.000Z'));
      setMarketSessionStatusSnapshot('MIXED', Date.now());
      const mixedRequest = vi.fn(async () => ({ price: 100 }));
      await runMarketDataRequest('default-gate:AAPL', mixedRequest);
      await runMarketDataRequest('default-gate:AAPL', mixedRequest);
      expect(mixedRequest).toHaveBeenCalledTimes(2);

      vi.setSystemTime(new Date('2026-12-07T02:30:00.000Z'));
      setMarketSessionStatusSnapshot('CLOSED', Date.now());
      setMarketRequestSessionForTests(null);
      const closedRequest = vi.fn(async () => ({ price: 101 }));
      await runMarketDataRequest('default-gate:AAPL', closedRequest);
      await runMarketDataRequest('default-gate:AAPL', closedRequest);
      expect(closedRequest).toHaveBeenCalledTimes(1);

      setMarketSessionStatusSnapshot('CLOSED', Date.now() - 16 * 60 * 1000);
      setMarketRequestSessionForTests(null);
      const staleRequest = vi.fn(async () => ({ price: 102 }));
      await runMarketDataRequest('default-gate:AAPL', staleRequest);
      await runMarketDataRequest('default-gate:AAPL', staleRequest);
      expect(staleRequest).toHaveBeenCalledTimes(2);
    } finally {
      clearMarketSessionStatusSnapshot();
      setMarketRequestSessionForTests(null);
      vi.useRealTimers();
    }
  });

  it('never restricts premarket, regular, postmarket or overnight requests', async () => {
    let session: 'PRE' | 'REGULAR' | 'POST' | 'OVERNIGHT' = 'PRE';
    const gate = createMarketRequestGate({ getSession: () => session });
    const request = vi.fn(async () => ({ price: 100 }));
    await gate('quote:AAPL', request);
    await gate('quote:AAPL', request);
    session = 'REGULAR';
    await gate('quote:AAPL', request);
    session = 'POST';
    await gate('quote:AAPL', request);
    session = 'OVERNIGHT';
    await gate('quote:AAPL', request);
    expect(request).toHaveBeenCalledTimes(5);
  });
});
