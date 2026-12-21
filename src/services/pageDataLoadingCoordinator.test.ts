import { describe, expect, it, vi } from 'vitest';
import { createPageDataLoadingCoordinator, getRequiredPageDataDomains } from './pageDataLoadingCoordinator';

function createFixture(role: 'admin' | 'guest' | null = 'admin') {
  let currentRole = role;
  let sessionKey = role ? role + ':account:1' : null;
  let now = 10_000;
  const calls: string[] = [];
  const loaders = {
    quotes: vi.fn(async () => { calls.push('quotes'); return true; }),
    'broker-account': vi.fn(async () => { calls.push('broker-account'); return true; }),
    'closed-history': vi.fn(async () => { calls.push('closed-history'); return true; }),
    'guest-projection': vi.fn(async () => { calls.push('guest-projection'); return true; }),
    'portfolio-checkpoint': vi.fn(async () => { calls.push('portfolio-checkpoint'); return true; })
  };
  const coordinator = createPageDataLoadingCoordinator({
    getRole: () => currentRole,
    getSessionKey: () => sessionKey,
    getActiveView: () => 'CLOSED_HISTORY',
    isVisible: () => true,
    isWorkspaceReady: () => true,
    getQuoteRefreshInterval: () => 15_000,
    loaders,
    now: () => now
  });
  return {
    coordinator, calls, loaders,
    setRole: (nextRole: 'admin' | 'guest' | null, nextKey?: string | null) => {
      currentRole = nextRole;
      sessionKey = nextRole ? (nextKey ?? nextRole + ':account:1') : null;
    },
    advance: (milliseconds: number) => { now += milliseconds; }
  };
}

describe('page-aware resource mapping', () => {
  it('selects only resources required by the active role and page', () => {
    expect(getRequiredPageDataDomains('admin', 'COMBINED')).toEqual(['quotes', 'portfolio-checkpoint']);
    expect(getRequiredPageDataDomains('admin', 'BALANCE')).toEqual(['quotes', 'broker-account', 'portfolio-checkpoint']);
    expect(getRequiredPageDataDomains('admin', 'CLOSED_HISTORY')).toEqual(['closed-history']);
    expect(getRequiredPageDataDomains('admin', 'SETTINGS')).toEqual([]);
    expect(getRequiredPageDataDomains('guest', 'BALANCE')).toEqual(['guest-projection', 'quotes']);
    expect(getRequiredPageDataDomains('guest', 'GUEST_HISTORY')).toEqual(['guest-projection']);
    expect(getRequiredPageDataDomains('guest', 'CLOSED_HISTORY')).toEqual([]);
  });

  it('maps explicit sections to only their required resources', () => {
    expect(getRequiredPageDataDomains('admin', 'CLOSED_HISTORY', 'cash-activity')).toEqual(['closed-history']);
    expect(getRequiredPageDataDomains('admin', 'CLOSED_HISTORY', 'broker-reconciliation')).toEqual(['broker-account', 'closed-history']);
    expect(getRequiredPageDataDomains('admin', 'COMBINED', 'performance-history')).toEqual([]);
    expect(getRequiredPageDataDomains('admin', 'SETTINGS', 'settings-user-management')).toEqual([]);
  });

  it('does not load remote resources for Settings', async () => {
    const fixture = createFixture('admin');
    await expect(fixture.coordinator.requestPage('SETTINGS', 'navigation')).resolves.toBe(true);
    expect(fixture.calls).toEqual([]);
  });
});

describe('page-aware resource lifecycle', () => {
  it('keeps accepted-snapshot startup quote-only, then loads remaining page resources after readiness', async () => {
    const fixture = createFixture('admin');
    await expect(fixture.coordinator.requestPage('COMBINED', 'startup')).resolves.toBe(true);
    expect(fixture.calls).toEqual(['quotes']);
    await expect(fixture.coordinator.requestPage('COMBINED', 'navigation')).resolves.toBe(true);
    expect(fixture.calls).toEqual(['quotes']);
    await expect(fixture.coordinator.requestPage('COMBINED', 'scheduled')).resolves.toBe(true);
    expect(fixture.calls.at(-1)).toBe('portfolio-checkpoint');
  });

  it('loads guest projection before quotes and never loads admin data', async () => {
    const fixture = createFixture('guest');
    await expect(fixture.coordinator.requestPage('BALANCE', 'navigation')).resolves.toBe(true);
    expect(fixture.calls).toEqual(['guest-projection', 'quotes']);
    expect(fixture.loaders['broker-account']).not.toHaveBeenCalled();
    expect(fixture.loaders['closed-history']).not.toHaveBeenCalled();
    expect(fixture.loaders['portfolio-checkpoint']).not.toHaveBeenCalled();
  });

  it('forces a current administrator Balance refresh without creating a portfolio checkpoint', async () => {
    const fixture = createFixture('admin');
    await fixture.coordinator.requestPage('BALANCE', 'navigation');

    await expect(fixture.coordinator.requestPage('BALANCE', 'refresh')).resolves.toBe(true);

    expect(fixture.loaders.quotes).toHaveBeenCalledTimes(2);
    expect(fixture.loaders['broker-account']).toHaveBeenCalledTimes(2);
    expect(fixture.loaders['portfolio-checkpoint']).not.toHaveBeenCalled();
  });


  it('queues an explicit Balance refresh behind weaker in-flight loads', async () => {
    type Trigger = 'startup' | 'navigation' | 'section' | 'scheduled' | 'visibility' | 'refresh';
    type Domain = 'quotes' | 'broker-account';
    const calls: Array<{ domain: Domain; trigger: Trigger }> = [];
    const navigationResolvers: Partial<Record<Domain, (succeeded: boolean) => void>> = {};
    const refreshResolvers: Partial<Record<Domain, (succeeded: boolean) => void>> = {};
    const createLoader = (domain: Domain) => vi.fn((trigger: Trigger) => {
      calls.push({ domain, trigger });
      return new Promise<boolean>((resolve) => {
        if (trigger === 'navigation') navigationResolvers[domain] = resolve;
        else if (trigger === 'refresh') refreshResolvers[domain] = resolve;
        else resolve(true);
      });
    });
    const quotes = createLoader('quotes');
    const brokerAccount = createLoader('broker-account');
    const coordinator = createPageDataLoadingCoordinator({
      getRole: () => 'admin',
      getSessionKey: () => 'admin:account:1:generation-1',
      getActiveView: () => 'BALANCE',
      isVisible: () => true,
      isWorkspaceReady: () => true,
      getQuoteRefreshInterval: () => 15_000,
      loaders: { quotes, 'broker-account': brokerAccount }
    });

    const navigationRequest = coordinator.requestPage('BALANCE', 'navigation');
    await Promise.resolve();
    expect(calls).toEqual([
      { domain: 'quotes', trigger: 'navigation' },
      { domain: 'broker-account', trigger: 'navigation' }
    ]);

    const refreshRequest = coordinator.requestPage('BALANCE', 'refresh');
    await Promise.resolve();
    expect(calls).toHaveLength(2);

    navigationResolvers.quotes?.(true);
    navigationResolvers['broker-account']?.(true);
    await expect(navigationRequest).resolves.toBe(true);

    expect(calls).toEqual([
      { domain: 'quotes', trigger: 'navigation' },
      { domain: 'broker-account', trigger: 'navigation' },
      { domain: 'quotes', trigger: 'refresh' },
      { domain: 'broker-account', trigger: 'refresh' }
    ]);
    refreshResolvers.quotes?.(true);
    refreshResolvers['broker-account']?.(true);
    await expect(refreshRequest).resolves.toBe(true);
  });

  it('cancels a queued explicit refresh when the account session changes', async () => {
    type Trigger = 'startup' | 'navigation' | 'section' | 'scheduled' | 'visibility' | 'refresh';
    type Domain = 'quotes' | 'broker-account';
    let sessionKey = 'admin:account:1:generation-1';
    const calls: Array<{ domain: Domain; trigger: Trigger }> = [];
    const navigationResolvers: Partial<Record<Domain, (succeeded: boolean) => void>> = {};
    const createLoader = (domain: Domain) => vi.fn((trigger: Trigger) => {
      calls.push({ domain, trigger });
      return new Promise<boolean>((resolve) => {
        if (trigger === 'navigation') navigationResolvers[domain] = resolve;
        else resolve(true);
      });
    });
    const quotes = createLoader('quotes');
    const brokerAccount = createLoader('broker-account');
    const coordinator = createPageDataLoadingCoordinator({
      getRole: () => 'admin',
      getSessionKey: () => sessionKey,
      getActiveView: () => 'BALANCE',
      isVisible: () => true,
      isWorkspaceReady: () => true,
      getQuoteRefreshInterval: () => 15_000,
      loaders: { quotes, 'broker-account': brokerAccount }
    });

    const navigationRequest = coordinator.requestPage('BALANCE', 'navigation');
    await Promise.resolve();
    const refreshRequest = coordinator.requestPage('BALANCE', 'refresh');
    sessionKey = 'admin:account:1:generation-2';
    navigationResolvers.quotes?.(true);
    navigationResolvers['broker-account']?.(true);

    await expect(Promise.all([navigationRequest, refreshRequest])).resolves.toEqual([false, false]);
    expect(calls).toEqual([
      { domain: 'quotes', trigger: 'navigation' },
      { domain: 'broker-account', trigger: 'navigation' }
    ]);
  });

  it('refreshes the guest projection before assigned quotes even when both resources are fresh', async () => {
    const fixture = createFixture('guest');
    await fixture.coordinator.requestPage('BALANCE', 'navigation');

    await expect(fixture.coordinator.requestPage('BALANCE', 'refresh')).resolves.toBe(true);

    expect(fixture.calls).toEqual([
      'guest-projection', 'quotes',
      'guest-projection', 'quotes'
    ]);
    expect(fixture.loaders['broker-account']).not.toHaveBeenCalled();
    expect(fixture.loaders['portfolio-checkpoint']).not.toHaveBeenCalled();
  });

  it('re-quotes newly assigned guest tickers after refresh and does not quote stale assignments on failure', async () => {
    const fixture = createFixture('guest');
    await fixture.coordinator.requestPage('BALANCE', 'startup');
    fixture.loaders['guest-projection']
      .mockImplementationOnce(async () => { fixture.calls.push('guest-projection'); return false; })
      .mockImplementationOnce(async () => { fixture.calls.push('guest-projection'); return true; });
    await expect(fixture.coordinator.requestPage('BALANCE', 'navigation')).resolves.toBe(false);
    expect(fixture.calls).toEqual(['quotes', 'guest-projection']);
    await expect(fixture.coordinator.requestPage('BALANCE', 'navigation')).resolves.toBe(true);
    expect(fixture.calls.slice(-2)).toEqual(['guest-projection', 'quotes']);
  });

  it('checkpoints a refreshed broker resource even while the checkpoint freshness window is still valid', async () => {
    let currentTime = 10_000;
    const quotes = vi.fn(async () => true);
    const broker = vi.fn(async () => true);
    const checkpoint = vi.fn(async () => true);
    const coordinator = createPageDataLoadingCoordinator({
      getRole: () => 'admin',
      getSessionKey: () => 'admin:account:1:generation-1',
      getActiveView: () => 'COMBINED',
      isVisible: () => true,
      isWorkspaceReady: () => true,
      getQuoteRefreshInterval: () => 120_000,
      loaders: { quotes, 'broker-account': broker, 'portfolio-checkpoint': checkpoint },
      now: () => currentTime
    });
    await coordinator.requestPage('BALANCE', 'scheduled');
    currentTime += 60_001;
    await coordinator.requestPage('BALANCE', 'scheduled');
    expect(quotes).toHaveBeenCalledTimes(1);
    expect(broker).toHaveBeenCalledTimes(2);
    expect(checkpoint).toHaveBeenCalledTimes(2);
  });

  it('coalesces simultaneous requests for one resource', async () => {
    const fixture = createFixture('admin');
    let release!: (value: boolean) => void;
    fixture.loaders['closed-history'].mockImplementationOnce(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const first = fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    const second = fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.loaders['closed-history']).toHaveBeenCalledTimes(1);
    release(true);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  });

  it('reuses a fresh resource on navigation and refreshes it after the 60-second window', async () => {
    const fixture = createFixture('admin');
    await fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    await fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    expect(fixture.loaders['closed-history']).toHaveBeenCalledTimes(1);
    fixture.advance(60_001);
    await fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    expect(fixture.loaders['closed-history']).toHaveBeenCalledTimes(2);
  });

  it('retries failed resources instead of marking them fresh', async () => {
    const fixture = createFixture('admin');
    fixture.loaders['closed-history'].mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation')).resolves.toBe(false);
    await expect(fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation')).resolves.toBe(true);
    expect(fixture.loaders['closed-history']).toHaveBeenCalledTimes(2);
  });

  it('forces revalidation after a page becomes visible', async () => {
    const fixture = createFixture('admin');
    await fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    await fixture.coordinator.requestPage('CLOSED_HISTORY', 'visibility');
    expect(fixture.loaders['closed-history']).toHaveBeenCalledTimes(2);
  });

  it('keeps startup quote-only for guests until the guest snapshot-ready gate settles', async () => {
    const fixture = createFixture('guest');
    await expect(fixture.coordinator.requestPage('BALANCE', 'startup')).resolves.toBe(true);
    expect(fixture.calls).toEqual(['quotes']);
  });

  it('resets freshness when the account session generation changes', async () => {
    const fixture = createFixture('admin');
    await fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    fixture.setRole('admin', 'admin:account:1:generation-2');
    await fixture.coordinator.requestPage('CLOSED_HISTORY', 'navigation');
    expect(fixture.loaders['closed-history']).toHaveBeenCalledTimes(2);
  });

  it('waits for the workspace-ready gate before loading non-startup domains', async () => {
    let ready = false;
    const quotes = vi.fn(async () => true);
    const broker = vi.fn(async () => true);
    const checkpoint = vi.fn(async () => true);
    const coordinator = createPageDataLoadingCoordinator({
      getRole: () => 'admin',
      getSessionKey: () => 'admin:1:generation-1',
      getActiveView: () => 'BALANCE',
      isVisible: () => true,
      isWorkspaceReady: () => ready,
      getQuoteRefreshInterval: () => 60_000,
      loaders: { quotes, 'broker-account': broker, 'portfolio-checkpoint': checkpoint }
    });
    await expect(coordinator.requestPage('BALANCE', 'startup')).resolves.toBe(true);
    expect(quotes).toHaveBeenCalledTimes(1);
    expect(broker).not.toHaveBeenCalled();
    await expect(coordinator.requestPage('BALANCE', 'navigation')).resolves.toBe(false);
    expect(broker).not.toHaveBeenCalled();
    ready = true;
    await expect(coordinator.requestPage('BALANCE', 'navigation')).resolves.toBe(true);
    expect(broker).toHaveBeenCalledTimes(1);
    expect(checkpoint).not.toHaveBeenCalled();
    await expect(coordinator.requestPage('BALANCE', 'scheduled')).resolves.toBe(true);
    expect(checkpoint).toHaveBeenCalledTimes(1);
  });
});
