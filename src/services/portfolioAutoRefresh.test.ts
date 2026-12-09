import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPortfolioAutoRefreshScheduler,
  DEFAULT_ADMIN_REFRESH_INTERVAL_MS,
  DEFAULT_GUEST_REFRESH_INTERVAL_MS,
  normalizeQuoteRefreshInterval
} from './portfolioAutoRefresh';

describe('portfolio automatic refresh policy', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('enforces a supported non-zero role default for legacy or invalid values', () => {
    expect(normalizeQuoteRefreshInterval('15000')).toBe(15_000);
    expect(normalizeQuoteRefreshInterval('0', DEFAULT_GUEST_REFRESH_INTERVAL_MS)).toBe(DEFAULT_GUEST_REFRESH_INTERVAL_MS);
    expect(normalizeQuoteRefreshInterval(0, DEFAULT_ADMIN_REFRESH_INTERVAL_MS)).toBe(DEFAULT_ADMIN_REFRESH_INTERVAL_MS);
    expect(normalizeQuoteRefreshInterval('20000', DEFAULT_GUEST_REFRESH_INTERVAL_MS)).toBe(15_000);
    expect(normalizeQuoteRefreshInterval('', DEFAULT_GUEST_REFRESH_INTERVAL_MS)).toBe(15_000);
    expect(normalizeQuoteRefreshInterval('invalid', DEFAULT_ADMIN_REFRESH_INTERVAL_MS)).toBe(60_000);
    expect(DEFAULT_ADMIN_REFRESH_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_GUEST_REFRESH_INTERVAL_MS).toBe(15_000);
  });

  it('keeps admin quote checkpoints selected while broker and history refresh stay on 60 seconds', async () => {
    vi.useFakeTimers();
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncState = vi.fn();
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin',
      isVisible: () => true,
      refreshQuotes,
      refreshSupplemental,
      syncState,
      syncHistory
    });

    scheduler.configure(15_000, 'admin');
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(refreshQuotes).toHaveBeenCalledTimes(4);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    expect(syncHistory).toHaveBeenCalledTimes(1);
    // The t=60s shared checkpoint follows history, not the quote timer.
    expect(syncState).toHaveBeenCalledTimes(4);
    scheduler.stop();
  });

  it('refreshes guest quotes at the selected cadence and the assigned projection every 60 seconds', async () => {
    vi.useFakeTimers();
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncState = vi.fn();
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'guest',
      isVisible: () => true,
      refreshQuotes,
      refreshSupplemental,
      syncState,
      syncHistory
    });

    scheduler.configure(15_000, 'guest');
    await vi.advanceTimersByTimeAsync(60_000);

    // The 60-second projection refresh includes a quote batch after hydration.
    expect(refreshQuotes).toHaveBeenCalledTimes(3);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    expect(syncState).not.toHaveBeenCalled();
    expect(syncHistory).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('forces a fresh workspace checkpoint after history when an older checkpoint is still running', async () => {
    vi.useFakeTimers();
    let releaseFirstSync: (() => void) | undefined;
    const syncState = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirstSync = resolve; }))
      .mockImplementation(() => Promise.resolve());
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin',
      isVisible: () => true,
      refreshQuotes: vi.fn(),
      refreshSupplemental: vi.fn(),
      syncHistory,
      syncState
    });

    scheduler.configure(15_000, 'admin');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(syncState).toHaveBeenCalledTimes(1);

    // The 15-second checkpoint remains in-flight across the 60-second boundary.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(syncHistory).toHaveBeenCalledTimes(1);
    expect(syncState).toHaveBeenCalledTimes(1);

    releaseFirstSync?.();
    await vi.waitFor(() => expect(syncState).toHaveBeenCalledTimes(2));
    scheduler.stop();
  });

  it('does not duplicate the state checkpoint when the selected cadence is 60 seconds', async () => {
    vi.useFakeTimers();
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncState = vi.fn();
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin',
      isVisible: () => true,
      refreshQuotes,
      refreshSupplemental,
      syncState,
      syncHistory
    });

    scheduler.configure(60_000, 'admin');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(refreshQuotes).toHaveBeenCalledTimes(1);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    expect(syncHistory).toHaveBeenCalledTimes(1);
    expect(syncState).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('waits for the initial workspace sync before timer, manual, and visibility refreshes', async () => {
    vi.useFakeTimers();
    let workspaceReady = false;
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncState = vi.fn();
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin',
      isVisible: () => true,
      isWorkspaceReady: () => workspaceReady,
      refreshQuotes,
      refreshSupplemental,
      syncState,
      syncHistory
    });

    scheduler.configure(15_000, 'admin');
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(scheduler.refreshNow()).resolves.toBe(false);
    await expect(scheduler.onVisibilityChange()).resolves.toBe(false);

    expect(refreshQuotes).not.toHaveBeenCalled();
    expect(refreshSupplemental).not.toHaveBeenCalled();
    expect(syncHistory).not.toHaveBeenCalled();
    expect(syncState).not.toHaveBeenCalled();

    workspaceReady = true;
    await expect(scheduler.onVisibilityChange()).resolves.toBe(true);
    expect(refreshQuotes).toHaveBeenCalledTimes(1);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    expect(syncHistory).toHaveBeenCalledTimes(1);
    expect(syncState).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('defers history and workspace checkpoints until both core admin refresh branches finish', async () => {
    const sequence: string[] = [];
    let releaseQuotes: (() => void) | undefined;
    let releaseHistory: (() => void) | undefined;
    const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin',
      isVisible: () => true,
      refreshQuotes: async () => {
        sequence.push('quotes-start');
        await new Promise<void>((resolve) => { releaseQuotes = resolve; });
        sequence.push('quotes-finished');
      },
      refreshSupplemental: async () => { sequence.push('broker-refresh-finished'); },
      syncHistory: async () => {
        sequence.push('history-start');
        await historyGate;
        sequence.push('history-finished');
      },
      syncState: async () => { sequence.push('state-sync'); }
    });
    scheduler.configure(60_000, 'admin');
    const cycle = scheduler.refreshNow();

    await vi.waitFor(() => expect(sequence).toContain('broker-refresh-finished'));
    expect(sequence).not.toContain('history-start');
    expect(sequence).not.toContain('state-sync');

    releaseQuotes?.();
    await vi.waitFor(() => expect(sequence).toContain('history-start'));
    expect(sequence).toContain('quotes-finished');
    expect(sequence).not.toContain('state-sync');

    releaseHistory?.();
    await expect(cycle).resolves.toBe(true);
    expect(sequence.indexOf('history-start')).toBeGreaterThan(sequence.indexOf('quotes-finished'));
    expect(sequence.indexOf('state-sync')).toBeGreaterThan(sequence.indexOf('history-finished'));
    scheduler.stop();
  });

  it('runs guest hydration before quoting the newly assigned holdings on manual refresh', async () => {
    const sequence: string[] = [];
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'guest',
      isVisible: () => true,
      refreshQuotes: () => { sequence.push('generic quotes'); },
      refreshSupplemental: async () => {
        sequence.push('guest snapshot and LOTS ledger');
        sequence.push('quotes for updated assignments');
      }
    });

    scheduler.configure(30_000, 'guest');
    await expect(scheduler.refreshNow()).resolves.toBe(true);
    expect(sequence).toEqual(['guest snapshot and LOTS ledger', 'quotes for updated assignments']);
    scheduler.stop();
  });

  it('refreshes all admin sources on manual refresh', async () => {
    const completed: string[] = [];
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin',
      isVisible: () => true,
      refreshQuotes: async () => { completed.push('quotes'); },
      refreshSupplemental: async () => { completed.push('broker fallback, trades and orders'); },
      syncState: async () => { completed.push('portfolio cloud state'); },
      syncHistory: async () => { completed.push('closed history and cashflows'); }
    });

    scheduler.configure(60_000, 'admin');
    await expect(scheduler.refreshNow()).resolves.toBe(true);
    expect(completed).toContain('quotes');
    expect(completed).toContain('broker fallback, trades and orders');
    expect(completed).toContain('closed history and cashflows');
    expect(completed).toContain('portfolio cloud state');
    scheduler.stop();
  });

  it('refreshes both roles immediately after a hidden tab becomes visible', async () => {
    vi.useFakeTimers();
    let visible = false;
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncState = vi.fn();
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin',
      isVisible: () => visible,
      refreshQuotes,
      refreshSupplemental,
      syncState,
      syncHistory
    });

    scheduler.configure(15_000, 'admin');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshQuotes).not.toHaveBeenCalled();
    expect(refreshSupplemental).not.toHaveBeenCalled();
    expect(syncState).not.toHaveBeenCalled();
    expect(syncHistory).not.toHaveBeenCalled();

    visible = true;
    await scheduler.onVisibilityChange();
    expect(refreshQuotes).toHaveBeenCalledTimes(1);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    expect(syncHistory).toHaveBeenCalledTimes(1);
    expect(syncState).toHaveBeenCalled();
    scheduler.stop();
  });

  it('treats an explicit false result as an incomplete sync rather than a successful no-op', async () => {
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'guest',
      isVisible: () => true,
      refreshQuotes: vi.fn(),
      refreshSupplemental: async () => false
    });
    scheduler.configure(15_000, 'guest');
    await expect(scheduler.refreshNow()).resolves.toBe(false);
    scheduler.stop();
  });

  it('keeps automatic sync enabled when a legacy Off value is loaded', async () => {
    vi.useFakeTimers();
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'guest',
      isVisible: () => true,
      refreshQuotes,
      refreshSupplemental
    });

    expect(scheduler.configure(0, 'guest')).toBe(DEFAULT_GUEST_REFRESH_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(DEFAULT_GUEST_REFRESH_INTERVAL_MS);
    expect(refreshQuotes).toHaveBeenCalledTimes(1);
    expect(refreshSupplemental).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('does no automatic work when no account role is active', async () => {
    vi.useFakeTimers();
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => null,
      isVisible: () => true,
      refreshQuotes,
      refreshSupplemental
    });

    scheduler.configure(15_000, null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await scheduler.refreshNow()).toBe(false);
    expect(refreshQuotes).not.toHaveBeenCalled();
    expect(refreshSupplemental).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('replaces role timers and never runs the previous role after account switching', async () => {
    vi.useFakeTimers();
    let role: 'admin' | 'guest' = 'admin';
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncState = vi.fn();
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => role,
      isVisible: () => true,
      refreshQuotes,
      refreshSupplemental,
      syncState,
      syncHistory
    });

    scheduler.configure(15_000, 'admin');
    role = 'guest';
    scheduler.configure(30_000, 'guest');
    await vi.advanceTimersByTimeAsync(30_000);

    expect(refreshSupplemental).not.toHaveBeenCalled();
    expect(refreshQuotes).toHaveBeenCalledTimes(1);
    expect(syncState).not.toHaveBeenCalled();
    expect(syncHistory).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('uses active-page resources for scheduled and visibility work while keeping Manual Sync comprehensive', async () => {
    vi.useFakeTimers();
    const triggers: string[] = [];
    const refreshActivePage = vi.fn(async (trigger: 'scheduled' | 'visibility') => { triggers.push(trigger); });
    const refreshQuotes = vi.fn();
    const refreshSupplemental = vi.fn();
    const syncState = vi.fn();
    const syncHistory = vi.fn();
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'admin', isVisible: () => true, refreshActivePage,
      refreshQuotes, refreshSupplemental, syncState, syncHistory
    });
    scheduler.configure(15_000, 'admin');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(triggers).toEqual(['scheduled', 'scheduled']);
    expect(refreshQuotes).not.toHaveBeenCalled();
    expect(refreshSupplemental).not.toHaveBeenCalled();
    expect(syncHistory).not.toHaveBeenCalled();
    expect(syncState).not.toHaveBeenCalled();
    await scheduler.onVisibilityChange();
    expect(triggers.at(-1)).toBe('visibility');
    await expect(scheduler.refreshNow()).resolves.toBe(true);
    expect(refreshQuotes).toHaveBeenCalledTimes(1);
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    expect(syncHistory).toHaveBeenCalledTimes(1);
    expect(syncState).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('coalesces overlapping complete cycles and reports task errors', async () => {
    let resolveSupplemental: (() => void) | undefined;
    const refreshSupplemental = vi.fn(() => new Promise<void>((resolve) => { resolveSupplemental = resolve; }));
    const errors: unknown[] = [];
    const scheduler = createPortfolioAutoRefreshScheduler({
      getRole: () => 'guest',
      isVisible: () => true,
      refreshQuotes: vi.fn(),
      refreshSupplemental,
      onError: (_source, error) => errors.push(error)
    });

    scheduler.configure(15_000, 'guest');
    const first = scheduler.refreshNow();
    const second = scheduler.refreshNow();
    await Promise.resolve();
    expect(refreshSupplemental).toHaveBeenCalledTimes(1);
    resolveSupplemental?.();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(errors).toHaveLength(0);
    scheduler.stop();
  });
});
