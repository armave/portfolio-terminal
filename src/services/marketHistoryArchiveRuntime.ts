import type { MarketHistoryRequest, MarketHistoryResult } from './marketDataContracts';
import type { SessionIdentityToken } from '../utils/sessionIdentityGuard';
import type { SafeDiagnosticCategory } from './safeDiagnostics';
import {
  createMarketHistoryArchiveEntry,
  getMarketHistoryArchiveFetchRanges,
  marketHistoryArchiveEntryToResult,
  mergeMarketHistoryArchiveEntries,
  normalizeMarketHistoryArchiveEntry,
  type MarketHistoryArchiveEntry
} from './marketHistoryArchive';

export interface MarketHistoryArchiveRuntimeDependencies {
  getAccountRole: () => 'admin' | 'guest' | null;
  captureSession: () => SessionIdentityToken | null;
  isSessionCurrent: (session: SessionIdentityToken) => boolean;
  loadLocalArchive: () => Promise<MarketHistoryArchiveEntry[]>;
  saveLocalArchive: (entries: readonly MarketHistoryArchiveEntry[]) => Promise<boolean>;
  pullCloudArchive: (options: { isCurrentSession: () => boolean }) => Promise<MarketHistoryArchiveEntry[]>;
  pushCloudArchive: (
    entries: readonly MarketHistoryArchiveEntry[],
    options: { isCurrentSession: () => boolean }
  ) => Promise<boolean>;
  fetchDailyHistory: (request: MarketHistoryRequest) => Promise<MarketHistoryResult>;
  logSafeDiagnostic: (level: 'warn' | 'error', area: SafeDiagnosticCategory, error: unknown) => void;
  now?: () => number;
}

function createAbortError(): Error {
  const error = new Error('Market history request was cancelled because the account session changed.');
  error.name = 'AbortError';
  return error;
}

export function createMarketHistoryArchiveRuntime(dependencies: MarketHistoryArchiveRuntimeDependencies) {
  async function loadMarketHistory(
    request: MarketHistoryRequest
  ): Promise<MarketHistoryResult> {
    if (request.interval.trim().toUpperCase() !== 'D' &&
        request.interval.trim().toUpperCase() !== '1D') {
      throw new Error('The current TradeNet history archive supports daily candles only.');
    }
    const session = dependencies.captureSession();
    if (!session || !dependencies.getAccountRole()) {
      throw new Error('An authenticated portfolio session is required to load market history.');
    }
    const isCurrentSession = () =>
      dependencies.getAccountRole() !== null &&
      dependencies.isSessionCurrent(session) &&
      request.signal?.aborted !== true;
    if (!isCurrentSession()) throw createAbortError();

    let archive: MarketHistoryArchiveEntry[] = [];
    try {
      const local = await dependencies.loadLocalArchive();
      if (!isCurrentSession()) throw createAbortError();
      archive = mergeMarketHistoryArchiveEntries([], local);
    } catch (error) {
      if (!isCurrentSession()) throw createAbortError();
      dependencies.logSafeDiagnostic('warn', 'browser-storage', error);
    }

    const isAdmin = dependencies.getAccountRole() === 'admin';
    let cloudHydrated = false;
    if (isAdmin) {
      try {
        const cloud = await dependencies.pullCloudArchive({ isCurrentSession });
        if (!isCurrentSession()) throw createAbortError();
        archive = mergeMarketHistoryArchiveEntries(archive, cloud);
        cloudHydrated = cloud.length > 0;
      } catch (error) {
        if (!isCurrentSession()) throw createAbortError();
        dependencies.logSafeDiagnostic('warn', 'cloud-sync', error);
      }
    }

    const entryKey = request.instrument.id + ':1D';
    let current = archive.find(entry => entry.instrument.id + ':' + entry.interval === entryKey) ?? null;
    let refreshIssue: string | null = null;
    let changed = false;
    const ranges = getMarketHistoryArchiveFetchRanges(current, request.startAt, request.endAt);

    for (const range of ranges) {
      if (!isCurrentSession()) throw createAbortError();
      try {
        const fetched = await dependencies.fetchDailyHistory({
          ...request,
          startAt: range.startAt,
          endAt: range.endAt,
          interval: '1D'
        });
        if (!isCurrentSession()) throw createAbortError();
        if (!fetched.points.length || fetched.quality === 'unavailable') {
          throw new Error('The market-data provider returned no usable daily candles for a requested archive range.');
        }
        const next = createMarketHistoryArchiveEntry(fetched, range, request.instrument);
        archive = mergeMarketHistoryArchiveEntries(archive, [next]);
        current = archive.find(entry => entry.instrument.id + ':' + entry.interval === entryKey) ?? next;
        changed = true;
      } catch (error) {
        if (!isCurrentSession()) throw createAbortError();
        refreshIssue = error instanceof Error ? error.message : 'Daily market history is temporarily unavailable.';
        dependencies.logSafeDiagnostic('warn', 'market-data', error);
        break;
      }
    }

    if (!current) {
      throw new Error(refreshIssue || 'No saved daily market history is available for this instrument.');
    }

    if (changed && isCurrentSession()) {
      try {
        const saved = await dependencies.saveLocalArchive(archive);
        if (!isCurrentSession()) throw createAbortError();
        if (!saved) dependencies.logSafeDiagnostic('warn', 'browser-storage', new Error('Local market history archive write was not confirmed.'));
      } catch (error) {
        if (!isCurrentSession()) throw createAbortError();
        dependencies.logSafeDiagnostic('warn', 'browser-storage', error);
      }
      if (isAdmin && isCurrentSession()) {
        try {
          await dependencies.pushCloudArchive([current], { isCurrentSession });
        } catch (error) {
          if (!isCurrentSession()) throw createAbortError();
          dependencies.logSafeDiagnostic('warn', 'cloud-sync', error);
        }
      }
    } else if (archive.length > 0 && cloudHydrated && isAdmin && isCurrentSession()) {
      // A new device can recover the accepted cloud archive into its own local
      // account partition without requiring a provider request.
      try {
        await dependencies.saveLocalArchive(archive);
      } catch (error) {
        dependencies.logSafeDiagnostic('warn', 'browser-storage', error);
      }
    }

    const accepted = normalizeMarketHistoryArchiveEntry(current);
    if (!accepted) throw new Error('The saved daily market history archive is invalid.');
    return marketHistoryArchiveEntryToResult(accepted, {
      stale: refreshIssue !== null,
      issue: refreshIssue ? 'Refresh failed; showing the last successfully saved daily history.' : undefined
    });
  }

  return { loadMarketHistory };
}
