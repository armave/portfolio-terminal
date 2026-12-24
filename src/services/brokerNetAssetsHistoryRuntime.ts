import type { BrokerNetAssetsObservation } from '../types/portfolio';
import {
  isBrokerNetAssetsObservation,
  listBrokerReportBusinessDates,
  mergeBrokerNetAssetsHistory
} from '../domain/brokerNetAssetsHistory';

const BROKER_NET_ASSETS_REFRESH_DAY_MS = 86_400_000;
const BROKER_NET_ASSETS_REFRESH_HOUR_UTC = 6;
const BROKER_NET_ASSETS_REFRESH_MINUTE_UTC = 30;

/** Next browser refresh, 15 minutes after the Worker capture cron (06:15 UTC Tue-Sat). */
export function getNextBrokerNetAssetsHistoryRefreshAt(now = Date.now()): number {
  const timestamp = Number.isFinite(now) ? now : Date.now();
  const current = new Date(timestamp);
  let nextAt = Date.UTC(
    current.getUTCFullYear(),
    current.getUTCMonth(),
    current.getUTCDate(),
    BROKER_NET_ASSETS_REFRESH_HOUR_UTC,
    BROKER_NET_ASSETS_REFRESH_MINUTE_UTC
  );
  if (nextAt <= timestamp) nextAt += BROKER_NET_ASSETS_REFRESH_DAY_MS;

  // The Worker cron runs Tuesday through Saturday in UTC.
  while (new Date(nextAt).getUTCDay() < 2 || new Date(nextAt).getUTCDay() > 6) {
    nextAt += BROKER_NET_ASSETS_REFRESH_DAY_MS;
  }
  return nextAt;
}

export interface BrokerNetAssetsHistoryRefreshSchedulerDependencies {
  sync: () => Promise<unknown>;
  now?: () => number;
  scheduleTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancelTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  onError?: (error: unknown) => void;
}

/** Refresh the account-scoped server history once after each scheduled Worker capture. */
export function createBrokerNetAssetsHistoryRefreshScheduler(
  dependencies: BrokerNetAssetsHistoryRefreshSchedulerDependencies
): { start: () => void; stop: () => void } {
  const now = dependencies.now ?? Date.now;
  const scheduleTimeout = dependencies.scheduleTimeout ??
    ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancelTimeout = dependencies.cancelTimeout ?? ((handle) => clearTimeout(handle));
  let active = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const reportError = (error: unknown): void => {
    try {
      dependencies.onError?.(error);
    } catch {
      // A diagnostic failure must not disable the next scheduled refresh.
    }
  };

  const scheduleNext = (): void => {
    if (!active || timer !== null) return;
    const scheduledAt = now();
    const nextAt = getNextBrokerNetAssetsHistoryRefreshAt(scheduledAt);
    timer = scheduleTimeout(() => {
      timer = null;
      if (!active) return;
      scheduleNext();
      try {
        void dependencies.sync().catch(reportError);
      } catch (error) {
        reportError(error);
      }
    }, Math.max(0, nextAt - scheduledAt));
  };

  return {
    start: () => {
      if (active) return;
      active = true;
      scheduleNext();
    },
    stop: () => {
      active = false;
      if (timer !== null) cancelTimeout(timer);
      timer = null;
    }
  };
}

interface BrokerNetAssetsHistoryProgress {
  syncing: boolean;
  remainingCount: number;
}

export interface BrokerNetAssetsHistoryRuntimeDependencies {
  getScope: () => string | null;
  isScopeCurrent: (scope: string) => boolean;
  getRange: () => { startDate: string; endDate: string };
  getHistory: () => readonly BrokerNetAssetsObservation[];
  fetchReport: (reportDate: string) => Promise<BrokerNetAssetsObservation>;
  fetchStoredHistory?: () => Promise<unknown>;
  saveHistory: (history: BrokerNetAssetsObservation[], scope: string) => boolean;
  onChanged?: (scope: string, count: number) => void;
  onStatus?: (scope: string, status: BrokerNetAssetsHistoryProgress) => void;
  delay?: (milliseconds: number) => Promise<void>;
  minimumRequestIntervalMs?: number;
  maxReportsPerBatch?: number;
  scheduleNextBatch?: (callback: () => void, delayMs: number) => () => void;
}

export interface BrokerNetAssetsHistoryRuntime {
  sync: () => Promise<number>;
  getStatus: () => BrokerNetAssetsHistoryProgress;
  reset: () => void;
}

/** Sequentially backfills missing business-day broker reports without estimates or quote reconstruction. */
export function createBrokerNetAssetsHistoryRuntime(
  dependencies: BrokerNetAssetsHistoryRuntimeDependencies
): BrokerNetAssetsHistoryRuntime {
  const delay = dependencies.delay || ((milliseconds: number) =>
    new Promise<void>(resolve => setTimeout(resolve, milliseconds)));
  const minimumRequestIntervalMs = Number.isSafeInteger(dependencies.minimumRequestIntervalMs) &&
    Number(dependencies.minimumRequestIntervalMs) >= 0
    ? Number(dependencies.minimumRequestIntervalMs)
    : 1_050;
  const maxReportsPerBatch = Number.isSafeInteger(dependencies.maxReportsPerBatch) &&
    Number(dependencies.maxReportsPerBatch) > 0
    ? Math.min(60, Number(dependencies.maxReportsPerBatch))
    : 50;
  const batchPauseMs = 15_000;
  const maxConsecutiveUnavailableDates = 5;

  let generation = 0;
  let inFlight: Promise<number> | null = null;
  let inFlightScope: string | null = null;
  let cancelScheduledBatch: (() => void) | null = null;
  const unavailableDatesByScope = new Map<string, Set<string>>();
  const unavailableBeforeByScope = new Map<string, string>();
  const consecutiveUnavailableByScope = new Map<string, number>();
  let status: BrokerNetAssetsHistoryProgress = { syncing: false, remainingCount: 0 };

  const publishStatus = (scope: string, next: BrokerNetAssetsHistoryProgress): void => {
    status = next;
    dependencies.onStatus?.(scope, { ...next });
  };

  const isDeterministicallyUnavailable = (error: unknown): boolean => {
    if (!error || typeof error !== 'object') return false;
    const record = error as Record<string, unknown>;
    return record.code === 'broker_net_assets_report_unavailable' || record.status === 400;
  };

  const reset = (): void => {
    generation += 1;
    if (inFlightScope) publishStatus(inFlightScope, { syncing: false, remainingCount: 0 });
    cancelScheduledBatch?.();
    cancelScheduledBatch = null;
    inFlight = null;
    inFlightScope = null;
    unavailableDatesByScope.clear();
    unavailableBeforeByScope.clear();
    consecutiveUnavailableByScope.clear();
  };

  const sync = (): Promise<number> => {
    const scope = dependencies.getScope();
    if (!scope) {
      reset();
      return Promise.resolve(0);
    }
    if (inFlight && inFlightScope === scope) return inFlight;
    cancelScheduledBatch?.();
    cancelScheduledBatch = null;
    if (inFlightScope && inFlightScope !== scope) {
      publishStatus(inFlightScope, { syncing: false, remainingCount: 0 });
      generation += 1;
      inFlight = null;
      inFlightScope = null;
    }

    const runGeneration = ++generation;
    inFlightScope = scope;
    const current = (): boolean =>
      generation === runGeneration && dependencies.isScopeCurrent(scope);

    const run = async (): Promise<number> => {
      let changed = 0;
      try {
        if (!current()) return 0;
        const { startDate, endDate } = dependencies.getRange();
        if (dependencies.fetchStoredHistory) {
          try {
            const serverHistory = await dependencies.fetchStoredHistory();
            if (!current()) return 0;
            if (Array.isArray(serverHistory)) {
              const validServerHistory = serverHistory.filter(isBrokerNetAssetsObservation);
              const currentHistory = dependencies.getHistory();
              let mergedHistory = currentHistory.slice();
              let serverChanges = 0;
              for (const observation of validServerHistory) {
                const before = mergedHistory.find(item => item.reportDate === observation.reportDate);
                const next = mergeBrokerNetAssetsHistory(mergedHistory, observation);
                const after = next.find(item => item.reportDate === observation.reportDate);
                if (after && (!before || after.receivedAt !== before.receivedAt || after.netAssets !== before.netAssets)) {
                  serverChanges += 1;
                }
                mergedHistory = next;
              }
              if (serverChanges > 0) {
                if (!current() || !dependencies.saveHistory(mergedHistory, scope)) return 0;
                changed += serverChanges;
              }
            }
          } catch {
            // Keep the last-known-good local series and continue with the gap-filler.
          }
        }
        if (!current()) return changed;
        const existingDates = new Set(
          dependencies.getHistory()
            .filter(isBrokerNetAssetsObservation)
            .map(observation => observation.reportDate)
        );
        const unavailableDates = unavailableDatesByScope.get(scope) || new Set<string>();
        unavailableDatesByScope.set(scope, unavailableDates);
        const unavailableBefore = unavailableBeforeByScope.get(scope);
        const eligibleMissingDates = listBrokerReportBusinessDates(startDate, endDate)
          .filter(reportDate => !existingDates.has(reportDate))
          .filter(reportDate => !unavailableDates.has(reportDate))
          .filter(reportDate => !unavailableBefore || reportDate >= unavailableBefore);
        let remainingCount = eligibleMissingDates.length;
        // Fill the newest gaps first so the chart becomes useful immediately.
        // Older dates are fetched in bounded batches on a background schedule.
        const missingDates = eligibleMissingDates.slice(-maxReportsPerBatch).reverse();
        publishStatus(scope, { syncing: missingDates.length > 0, remainingCount });

        let consecutiveUnavailableDates = consecutiveUnavailableByScope.get(scope) || 0;
        for (let index = 0; index < missingDates.length; index += 1) {
          if (!current()) break;
          const reportDate = missingDates[index];
          try {
            const observation = await dependencies.fetchReport(reportDate);
            if (!current()) break;
            if (!isBrokerNetAssetsObservation(observation) || observation.reportDate !== reportDate) {
              const invalidReport = new Error('TradeNet returned an invalid broker Net Assets report.');
              Object.assign(invalidReport, { code: 'broker_net_assets_report_unavailable' });
              throw invalidReport;
            }

            const currentHistory = dependencies.getHistory();
            const next = mergeBrokerNetAssetsHistory(currentHistory, observation);
            const saved = dependencies.saveHistory(next, scope);
            if (!saved) break;
            const wasAddedOrUpdated = next.some(item =>
              item.reportDate === reportDate &&
              item.receivedAt === observation.receivedAt
            );
            if (wasAddedOrUpdated) changed += 1;
            consecutiveUnavailableDates = 0;
            consecutiveUnavailableByScope.set(scope, 0);
            remainingCount = Math.max(0, remainingCount - 1);
            publishStatus(scope, { syncing: index < missingDates.length - 1, remainingCount });
          } catch (error) {
            if (!current()) break;
            if (!isDeterministicallyUnavailable(error)) {
              // Authentication, rate limits, server failures, timeouts and unknown
              // transport errors pause the batch and retry this exact date later.
              break;
            }

            unavailableDates.add(reportDate);
            consecutiveUnavailableDates += 1;
            consecutiveUnavailableByScope.set(scope, consecutiveUnavailableDates);
            remainingCount = Math.max(0, remainingCount - 1);
            publishStatus(scope, { syncing: index < missingDates.length - 1, remainingCount });
            if (consecutiveUnavailableDates >= maxConsecutiveUnavailableDates) {
              // Older consecutive failures usually indicate pre-account history.
              // Keep a per-scope lower bound so later batches do not scan past it.
              unavailableBeforeByScope.set(scope, reportDate);
              break;
            }
          }

          if (index < missingDates.length - 1 && minimumRequestIntervalMs > 0) {
            await delay(minimumRequestIntervalMs);
          }
        }
        return changed;
      } finally {
        if (changed > 0 && current()) dependencies.onChanged?.(scope, changed);
        if (current()) {
          const { startDate, endDate } = dependencies.getRange();
          const storedDates = new Set(
            dependencies.getHistory()
              .filter(isBrokerNetAssetsObservation)
              .map(observation => observation.reportDate)
          );
          const unavailableDates = unavailableDatesByScope.get(scope) || new Set<string>();
          const unavailableBefore = unavailableBeforeByScope.get(scope);
          const remainingDates = listBrokerReportBusinessDates(startDate, endDate)
            .filter(reportDate => !storedDates.has(reportDate))
            .filter(reportDate => !unavailableDates.has(reportDate))
            .filter(reportDate => !unavailableBefore || reportDate >= unavailableBefore);
          publishStatus(scope, { syncing: false, remainingCount: remainingDates.length });
          if (dependencies.scheduleNextBatch && !cancelScheduledBatch && remainingDates.length > 0) {
            cancelScheduledBatch = dependencies.scheduleNextBatch(() => {
              cancelScheduledBatch = null;
              if (current()) void sync();
            }, batchPauseMs);
          }
        }
      }
    };

    const promise = run().finally(() => {
      if (generation === runGeneration && inFlight === promise) {
        inFlight = null;
        inFlightScope = null;
      }
    });
    inFlight = promise;
    return promise;
  };

  return { sync, getStatus: () => ({ ...status }), reset };
}
