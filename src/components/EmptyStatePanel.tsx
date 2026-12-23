import { getAppLanguage, translateText } from '../services/i18n';
import { emitUiEvent } from '../ui/uiEventBus';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';

export interface EmptyStatePanelProps {
  hasCashHoldings: boolean;
  brokerSnapshotLoaded: boolean;
  brokerSnapshotStatus: string;
}

export function EmptyStatePanel({
  hasCashHoldings,
  brokerSnapshotLoaded,
  brokerSnapshotStatus
}: EmptyStatePanelProps) {
  const applicationRuntime = useApplicationRuntime();
  const language = getAppLanguage();
  const snapshotNeedsAttention = brokerSnapshotStatus === 'stale' || brokerSnapshotStatus === 'error';
  const title = hasCashHoldings
    ? 'No active Margin positions'
    : snapshotNeedsAttention
      ? 'Broker refresh needs attention'
      : !brokerSnapshotLoaded
        ? 'Waiting for the first broker snapshot'
        : 'No active positions yet';
  const description = hasCashHoldings
    ? 'There are no active Margin positions. Your cash-funded holdings remain available in Balance.'
    : snapshotNeedsAttention
      ? brokerSnapshotLoaded
        ? 'The latest broker refresh failed. Your saved snapshot is still available; open Balance to review status and retry.'
        : 'The first broker snapshot could not be loaded. No holdings are confirmed yet; open Balance to review status and retry.'
      : !brokerSnapshotLoaded
        ? 'No Margin positions are confirmed yet. Check Balance for broker loading and data status.'
        : 'No active Margin or cash-funded holdings appear in the latest accepted snapshot. You can review Balance or restore a saved backup.';

  return (
    <section
      class="flex flex-col gap-3 rounded-lg"
      aria-labelledby="emptyPortfolioTitle"
      role={snapshotNeedsAttention ? 'alert' : 'status'}
      aria-live={snapshotNeedsAttention ? 'assertive' : 'polite'}
    >
      <div>
        <h1 id="emptyPortfolioTitle" class="text-lg font-black tracking-wide text-slate-100">
          {translateText(title, language)}
        </h1>
        <p class="mt-1 text-xs leading-relaxed text-slate-400">
          {translateText(description, language)}
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => { void applicationRuntime.navigation.navigate('BALANCE'); }}
          class="min-h-11 rounded border border-cyan-800 bg-cyan-950/40 px-3 py-2 text-xs font-bold text-cyan-200 transition hover:bg-cyan-900/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300"
        >
          {translateText('Review account holdings', language)}
        </button>
        <button
          type="button"
          onClick={() => emitUiEvent('settings:backup-import-request')}
          class="min-h-11 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-bold text-slate-200 transition hover:bg-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-purple-300"
        >
          {translateText('Import Backup', language)}
        </button>
      </div>
    </section>
  );
}
