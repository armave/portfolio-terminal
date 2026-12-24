import { describe, expect, it, vi } from 'vitest';
import { createBrokerNetAssetsHistoryRuntime } from './brokerNetAssetsHistoryRuntime';
import type { BrokerNetAssetsObservation } from '../types/portfolio';

function observation(reportDate: string, netAssets: number, receivedAt = 1): BrokerNetAssetsObservation {
  return {
    reportDate,
    timestamp: Date.parse(reportDate + 'T00:00:00.000Z'),
    netAssets,
    currency: 'USD',
    source: 'tradenet-broker-report',
    reportType: 'account_at_end',
    timePeriod: '23:59:59',
    receivedAt
  };
}

describe('broker Net Assets history backfill', () => {
  it('requests only missing business dates sequentially and persists broker values', async () => {
    let history = [observation('2026-12-21', 8200, 1)];
    const fetchReport = vi.fn(async (date: string) => observation(date, 8300, 2));
    const saveHistory = vi.fn((next: BrokerNetAssetsObservation[]) => {
      history = next;
      return true;
    });
    const onChanged = vi.fn();
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: scope => scope === 'admin:session-1',
      getRange: () => ({ startDate: '2026-12-18', endDate: '2026-12-23' }),
      getHistory: () => history,
      fetchReport,
      saveHistory,
      onChanged,
      delay: async () => undefined
    });

    await expect(runtime.sync()).resolves.toBe(3);
    expect(fetchReport.mock.calls.map(([date]) => date)).toEqual([
      '2026-12-23', '2026-12-22', '2026-12-18'
    ]);
    expect(history.map(item => item.reportDate)).toEqual([
      '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23'
    ]);
    expect(onChanged).toHaveBeenCalledWith('admin:session-1', 3);
  });

  it('merges server-captured observations before requesting only remaining client-side gaps', async () => {
    let history: BrokerNetAssetsObservation[] = [];
    const serverHistory = [observation("2026-12-22", 8_220, 10), observation("2026-12-23", 8_230, 11)];
    const fetchStoredHistory = vi.fn(async () => serverHistory);
    const fetchReport = vi.fn(async (date: string) => observation(date, 8_210, 12));
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => "admin:session-1",
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: "2026-12-21", endDate: "2026-12-23" }),
      getHistory: () => history,
      fetchStoredHistory,
      fetchReport,
      saveHistory: next => { history = next; return true; },
      delay: async () => undefined
    });

    await expect(runtime.sync()).resolves.toBe(3);
    expect(fetchStoredHistory).toHaveBeenCalledOnce();
    expect(fetchReport.mock.calls.map(([date]) => date)).toEqual(["2026-12-21"]);
    expect(history.map(item => item.reportDate)).toEqual(["2026-12-21", "2026-12-22", "2026-12-23"]);
    expect(history.find(item => item.reportDate === "2026-12-23")?.netAssets).toBe(8_230);
  });

  it('continues the local gap-filler when server history is temporarily unavailable', async () => {
    let history: BrokerNetAssetsObservation[] = [];
    const fetchReport = vi.fn(async (date: string) => observation(date, 8_210, 12));
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => "admin:session-1",
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: "2026-12-23", endDate: "2026-12-23" }),
      getHistory: () => history,
      fetchStoredHistory: async () => { throw new Error("server history unavailable"); },
      fetchReport,
      saveHistory: next => { history = next; return true; },
      delay: async () => undefined
    });

    await expect(runtime.sync()).resolves.toBe(1);
    expect(fetchReport).toHaveBeenCalledOnce();
    expect(history).toHaveLength(1);
  });

  it('backfills newest dates first in bounded batches and resumes on the background scheduler', async () => {
    let history: BrokerNetAssetsObservation[] = [];
    const scheduled = { callback: undefined as (() => void) | undefined };
    const fetchReport = vi.fn(async (date: string) => observation(date, 9000, fetchReport.mock.calls.length));
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: '2026-12-18', endDate: '2026-12-28' }),
      getHistory: () => history,
      fetchReport,
      saveHistory: next => { history = next; return true; },
      onChanged: () => undefined,
      delay: async () => undefined,
      maxReportsPerBatch: 2,
      scheduleNextBatch: callback => {
        scheduled.callback = callback;
        return () => { scheduled.callback = undefined; };
      }
    });

    await expect(runtime.sync()).resolves.toBe(2);
    expect(fetchReport.mock.calls.map(([date]) => date)).toEqual(['2026-12-28', '2026-12-24']);
    expect(scheduled.callback).toBeTypeOf('function');

    const resume = scheduled.callback;
    scheduled.callback = undefined;
    resume?.();
    // The scheduled next batch starts synchronously until its first awaited report.
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchReport.mock.calls.map(([date]) => date)).toEqual([
      '2026-12-28', '2026-12-24', '2026-12-23', '2026-12-22'
    ]);
    runtime.reset();
  });

  it('deduplicates concurrent sync calls for the same account session', async () => {
    let release: ((value: BrokerNetAssetsObservation) => void) | undefined;
    const fetchReport = vi.fn(() => new Promise<BrokerNetAssetsObservation>(resolve => {
      release = resolve;
    }));
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: '2026-12-22', endDate: '2026-12-22' }),
      getHistory: () => [],
      fetchReport,
      saveHistory: () => true,
      onChanged: () => undefined,
      delay: async () => undefined
    });

    const first = runtime.sync();
    const second = runtime.sync();
    expect(fetchReport).toHaveBeenCalledTimes(1);
    release?.(observation('2026-12-22', 100));
    await expect(Promise.all([first, second])).resolves.toEqual([1, 1]);
  });

  it('pauses and retries the exact missing date after transient errors', async () => {
    const fetchReport = vi.fn().mockRejectedValue(Object.assign(new Error('temporarily unavailable'), { status: 503 }));
    const saveHistory = vi.fn();
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: '2026-12-18', endDate: '2026-12-23' }),
      getHistory: () => [],
      fetchReport,
      saveHistory,
      onChanged: () => undefined,
      delay: async () => undefined
    });

    await expect(runtime.sync()).resolves.toBe(0);
    expect(fetchReport.mock.calls.map(([date]) => date)).toEqual(['2026-12-23']);
    expect(saveHistory).not.toHaveBeenCalled();
    expect(runtime.getStatus()).toEqual({ syncing: false, remainingCount: 4 });
  });

  it('skips deterministic unavailable dates and continues to older broker reports', async () => {
    let history: BrokerNetAssetsObservation[] = [];
    const fetchReport = vi.fn(async (date: string) => {
      if (date === '2026-12-23') {
        throw Object.assign(new Error('historical report unavailable'), { status: 400 });
      }
      return observation(date, 8_300, 2);
    });
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: '2026-12-18', endDate: '2026-12-23' }),
      getHistory: () => history,
      fetchReport,
      saveHistory: next => { history = next; return true; },
      onChanged: () => undefined,
      delay: async () => undefined
    });

    await expect(runtime.sync()).resolves.toBe(3);
    expect(fetchReport.mock.calls.map(([date]) => date)).toEqual([
      '2026-12-23', '2026-12-22', '2026-12-21', '2026-12-18'
    ]);
    expect(history.map(item => item.reportDate)).toEqual([
      '2026-12-18', '2026-12-21', '2026-12-22'
    ]);
  });

  it('stops after five consecutive unavailable dates and does not schedule older scans', async () => {
    const fetchReport = vi.fn().mockRejectedValue(Object.assign(new Error('report unavailable'), { status: 400 }));
    const scheduleNextBatch = vi.fn(() => () => undefined);
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: '2026-12-10', endDate: '2026-12-23' }),
      getHistory: () => [],
      fetchReport,
      saveHistory: () => true,
      onChanged: () => undefined,
      delay: async () => undefined,
      scheduleNextBatch
    });

    await expect(runtime.sync()).resolves.toBe(0);
    expect(fetchReport).toHaveBeenCalledTimes(5);
    expect(scheduleNextBatch).not.toHaveBeenCalled();
    expect(runtime.getStatus().syncing).toBe(false);
  });

  it('clears remembered unavailable dates on reset', async () => {
    const fetchReport = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('historical report unavailable'), { status: 400 }))
      .mockResolvedValue(observation('2026-12-23', 8_300, 2));
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: () => true,
      getRange: () => ({ startDate: '2026-12-23', endDate: '2026-12-23' }),
      getHistory: () => [],
      fetchReport,
      saveHistory: () => true,
      onChanged: () => undefined,
      delay: async () => undefined
    });

    await expect(runtime.sync()).resolves.toBe(0);
    await expect(runtime.sync()).resolves.toBe(0);
    expect(fetchReport).toHaveBeenCalledTimes(1);
    runtime.reset();
    await expect(runtime.sync()).resolves.toBe(1);
    expect(fetchReport).toHaveBeenCalledTimes(2);
  });

  it('does not persist a report after the authenticated account session changes', async () => {
    let current = true;
    let release: ((value: BrokerNetAssetsObservation) => void) | undefined;
    const saveHistory = vi.fn(() => true);
    const runtime = createBrokerNetAssetsHistoryRuntime({
      getScope: () => 'admin:session-1',
      isScopeCurrent: () => current,
      getRange: () => ({ startDate: '2026-12-22', endDate: '2026-12-22' }),
      getHistory: () => [],
      fetchReport: () => new Promise(resolve => { release = resolve; }),
      saveHistory,
      onChanged: () => undefined,
      delay: async () => undefined
    });

    const pending = runtime.sync();
    current = false;
    release?.(observation('2026-12-22', 100));
    await expect(pending).resolves.toBe(0);
    expect(saveHistory).not.toHaveBeenCalled();
  });
});
