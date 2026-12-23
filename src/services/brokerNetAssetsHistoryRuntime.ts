import type { BrokerNetAssetsObservation } from '../types/portfolio';
import {
  isBrokerNetAssetsObservation,
  listBrokerReportBusinessDates,
  mergeBrokerNetAssetsHistory
} from '../domain/brokerNetAssetsHistory';

export interface BrokerNetAssetsHistoryRuntimeDependencies {
  getScope: () => string | null;
  isScopeCurrent: (scope: string) => boolean;
  getRange: () => { startDate: string; endDate: string };
  getHistory: () => readonly BrokerNetAssetsObservation[];
  fetchReport: (reportDate: string) => Promise<BrokerNetAssetsObservation>;
  saveHistory: (history: BrokerNetAssetsObservation[], scope: string) => boolean;
  onChanged: (scope: string, count: number) => void;
  delay?: (milliseconds: number) => Promise<void>;
  minimumRequestIntervalMs?: number;
}

export interface BrokerNetAssetsHistoryRuntime {
  sync: () => Promise<number>;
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
    : 1_000;

  let generation = 0;
  let inFlight: Promise<number> | null = null;
  let inFlightScope: string | null = null;

  const reset = (): void => {
    generation += 1;
    inFlight = null;
    inFlightScope = null;
  };

  const sync = (): Promise<number> => {
    const scope = dependencies.getScope();
    if (!scope) return Promise.resolve(0);
    if (inFlight && inFlightScope === scope) return inFlight;

    const runGeneration = ++generation;
    inFlightScope = scope;
    const current = (): boolean =>
      generation === runGeneration && dependencies.isScopeCurrent(scope);

    const run = async (): Promise<number> => {
      let changed = 0;
      try {
        if (!current()) return 0;
        const { startDate, endDate } = dependencies.getRange();
        const existingDates = new Set(
          dependencies.getHistory()
            .filter(isBrokerNetAssetsObservation)
            .map(observation => observation.reportDate)
        );
        const missingDates = listBrokerReportBusinessDates(startDate, endDate)
          .filter(reportDate => !existingDates.has(reportDate));

        for (let index = 0; index < missingDates.length; index += 1) {
          if (!current()) break;
          const reportDate = missingDates[index];
          try {
            const observation = await dependencies.fetchReport(reportDate);
            if (!current()) break;
            if (!isBrokerNetAssetsObservation(observation) || observation.reportDate !== reportDate) {
              throw new Error('TradeNet returned an invalid broker Net Assets report.');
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
          } catch {
            // Keep the last-known-good series. A later startup can retry this date;
            // never substitute zero or an app-derived valuation after a failure.
            break;
          }

          if (index < missingDates.length - 1 && minimumRequestIntervalMs > 0) {
            await delay(minimumRequestIntervalMs);
          }
        }
        return changed;
      } finally {
        if (changed > 0 && current()) dependencies.onChanged(scope, changed);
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

  return { sync, reset };
}
