import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { emitUiEvent } from '../ui/uiEventBus';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import { getAppLanguage, translateText } from '../services/i18n';
import { InfoDisclosure } from './InfoDisclosure';
import { formatSettingsTimestamp, getManualSyncSourceResults } from './settingsPresentation';
import type { AuthUser } from '../services/api';
import type { ManualPortfolioSyncResult } from '../services/manualPortfolioSync';
import type { CloudStatus } from '../ui/uiStateStore';

interface SettingsSyncBackupSectionProps {
  account: AuthUser | null;
  refreshInterval: string;
  handleIntervalChange: (event: Event) => void;
  hasCloudConflict: boolean;
  cloudSyncStatus: CloudStatus;
  syncingPortfolio: boolean;
  handleManualPortfolioSync: () => Promise<void>;
  manualSyncResult: ManualPortfolioSyncResult | null;
  manualSyncCompletedAt: number | null;
  canManageBackups: boolean;
  backupRecoveryOpen: boolean;
  setBackupRecoveryOpen: (open: boolean) => void;
  dangerZoneOpen: boolean;
  setDangerZoneOpen: (open: boolean) => void;
}

export function SettingsSyncBackupSection({ account, refreshInterval, handleIntervalChange, hasCloudConflict, cloudSyncStatus, syncingPortfolio, handleManualPortfolioSync, manualSyncResult, manualSyncCompletedAt, canManageBackups, backupRecoveryOpen, setBackupRecoveryOpen, dangerZoneOpen, setDangerZoneOpen }: SettingsSyncBackupSectionProps) {
  const applicationRuntime = useApplicationRuntime();
  return (
    <>
      <section id="settings-data-section" class="settings-section" aria-labelledby="settingsDataTitle">
        <div class="settings-section-heading">
          <h2 id="settingsDataTitle">{translateText('Data & synchronization')}</h2>
          <p>{translateText('Manage automatic refresh preferences and review the last confirmed workspace synchronization.')}</p>
        </div>
        <div class="settings-data-grid">
          <div class="settings-toolbar__card settings-refresh-card flex flex-col gap-3">
            <div class="settings-refresh-heading flex flex-wrap items-center justify-between gap-2">
              <label class="settings-refresh-interval flex min-w-0 flex-wrap items-center gap-2 text-[10px] uppercase tracking-wider text-slate-500 md:justify-start justify-center">
                {translateText('Automatic refresh interval')}
                <select
                  id="quoteRefreshInterval"
                  value={refreshInterval}
                  onChange={handleIntervalChange}
                  aria-label={translateText('Automatic portfolio refresh interval')}
                  class="h-9 bg-slate-900 border border-slate-700 text-xs px-2 py-1 rounded text-slate-300 focus:outline-none focus:border-cyan-500"
                 {...nonAuthFieldProps}>
                  <option value="15000">{translateText('15 sec')}</option>
                  <option value="30000">{translateText('30 sec')}</option>
                  <option value="60000">{translateText('1 min')}</option>
                </select>
              </label>
            </div>
            <InfoDisclosure label={translateText('Synchronization details', getAppLanguage())} className="settings-refresh-description">
              <p>{translateText(account?.role === 'guest'
                ? 'Assigned-stock quotes follow the selected interval. Your assigned holdings and LOTS history refresh independently every 60 seconds. Returning to the app triggers a fresh role-scoped refresh.'
                : 'Market quotes and administrator workspace checkpoints follow the selected interval. Broker REST fallback, executed-trade and active-order catch-up, Closed History and cashflows use separate refresh paths; healthy TradeNet streams update from events. Returning to the app triggers a fresh role-scoped refresh.')}</p>
            </InfoDisclosure>
            <div class="settings-cadence-grid" aria-label={translateText('Synchronization cadence')}>
              {account?.role === 'guest' ? <>
                <div><span>{translateText('Assigned-stock quotes')}</span><strong>{translateText('Selected interval')}</strong></div>
                <div><span>{translateText('Assigned holdings & LOTS history')}</span><strong>{translateText('Fixed 60-second cadence')}</strong></div>
                <div><span>{translateText('Manual refresh')}</span><strong>{translateText('Available on demand')}</strong></div>
              </> : <>
                <div><span>{translateText('Market quotes & workspace checkpoints')}</span><strong>{translateText('Selected interval')}</strong></div>
                <div><span>{translateText('Broker fallback & closed history')}</span><strong>{translateText('Independent 60-second cadence')}</strong></div>
                <div><span>{translateText('TradeNet account streams')}</span><strong>{translateText('Event-driven when healthy')}</strong></div>
              </>}
            </div>
            <div class="settings-sync-status flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/60 px-3 py-2" role="status" aria-live="polite">
              <span class="text-[11px] font-semibold text-slate-300">{translateText(account?.role === 'guest' ? 'Assigned portfolio refresh status' : 'Cloud workspace status')}</span>
              <span class={hasCloudConflict ? 'text-[11px] font-semibold text-amber-200' : cloudSyncStatus.status === 'synced' ? 'text-[11px] font-semibold text-emerald-300' : cloudSyncStatus.status === 'error' ? 'text-[11px] font-semibold text-rose-300' : 'text-[11px] font-semibold text-amber-200'}>
                {translateText(account?.role === 'guest'
                  ? cloudSyncStatus.status === 'synced' ? 'Assigned data refresh confirmed' : cloudSyncStatus.status === 'syncing' ? 'Assigned data refresh in progress' : cloudSyncStatus.status === 'error' ? 'Assigned data refresh failed' : 'Assigned data refresh status not checked'
                  : hasCloudConflict ? 'Cloud sync needs recovery' : cloudSyncStatus.status === 'synced' ? 'Cloud sync confirmed' : cloudSyncStatus.status === 'syncing' ? 'Cloud sync in progress' : cloudSyncStatus.status === 'error' ? 'Cloud sync failed' : 'Cloud sync status not checked')}
              </span>
              <span class="w-full text-[10px] text-slate-500">
                {translateText(account?.role === 'guest' ? 'Last successful assigned-data refresh' : 'Last successful cloud sync')}: {formatSettingsTimestamp(cloudSyncStatus.lastSyncedAt)}
              </span>
            </div>

            <div class="settings-data-actions flex flex-wrap items-center gap-2">
              {(account?.role === "admin" || account?.role === "guest") && <button
                type="button"
                onClick={() => void handleManualPortfolioSync()}
                disabled={syncingPortfolio || hasCloudConflict}
                aria-busy={syncingPortfolio}
                aria-label={translateText('Sync portfolio')}
                title={translateText(hasCloudConflict ? 'Resolve the cloud conflict before syncing' : 'Sync portfolio')}
                class="settings-sync-button min-h-11 rounded border border-cyan-700 bg-cyan-950/40 px-3 text-xs font-bold text-cyan-200 hover:bg-cyan-900/50 disabled:cursor-not-allowed disabled:opacity-50"
              >{syncingPortfolio ? translateText('Syncing…') : translateText('Sync portfolio now')}</button>}

            </div>
            {manualSyncResult && <section class="settings-manual-sync-results" role={manualSyncResult.success ? 'status' : 'alert'} aria-live={manualSyncResult.success ? 'polite' : 'assertive'} aria-label={translateText('Last manual sync')}>
              <div class="settings-manual-sync-heading">
                <div>
                  <h3>{translateText('Last manual sync')}</h3>
                  <p>{translateText(manualSyncResult.success ? 'Completed' : 'Completed with issues')} · {formatSettingsTimestamp(manualSyncCompletedAt)}</p>
                </div>
                <span class={manualSyncResult.success ? 'is-success' : 'is-warning'}>{translateText(manualSyncResult.success ? 'Succeeded' : 'Completed with issues')}</span>
              </div>
              <ul>
                {getManualSyncSourceResults(manualSyncResult).map((source) => <li key={source.label}>
                  <span>{translateText(source.label)}</span>
                  <strong class={source.succeeded ? 'is-success' : 'is-warning'}>{translateText(source.succeeded ? 'Succeeded' : 'Unavailable')}</strong>
                </li>)}
              </ul>
              {!manualSyncResult.success && <p class="settings-manual-sync-footnote" role="note">{translateText('One or more requested sources could not be confirmed in this run. Successful sources may still have refreshed; review each source below. An unavailable result does not diagnose current connectivity.')}</p>}
              <p class="settings-manual-sync-footnote">{translateText('Manual sync reports the result of that request only; it is not a live connection monitor.')}</p>
            </section>}


          </div>
        </div>
      </section>

      {canManageBackups && <section id="settings-recovery-section" class="settings-section" aria-labelledby="settingsRecoveryTitle">
        <details
          class="settings-backup-disclosure grid min-w-0 gap-3"
          open={backupRecoveryOpen}
          onToggle={(event) => setBackupRecoveryOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary class="settings-section-heading flex min-w-0 cursor-pointer list-none items-center justify-between gap-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
            <div class="min-w-0 flex-1">
              <h2 id="settingsRecoveryTitle">{translateText('Backup & recovery')}</h2>
              <p>{translateText('Export a JSON snapshot or validate and import a previous backup. Recovery actions that replace local data are clearly separated from routine synchronization.')}</p>
            </div>
            <span aria-hidden="true" class="shrink-0 text-sm font-bold text-slate-400">{backupRecoveryOpen ? '−' : '+'}</span>
          </summary>
          <div class="space-y-3">
                    {hasCloudConflict && <section
              id="settingsCloudConflictRecovery"
              aria-labelledby="settingsCloudConflictTitle"
              role="alert"
              class="settings-cloud-conflict flex flex-col gap-3 rounded-lg border border-amber-700/60 bg-amber-950/20 px-3 py-3"
            >
              <div class="flex items-start gap-2">
                <span aria-hidden="true" class="mt-0.5 shrink-0 text-amber-300">⚠</span>
                <div class="min-w-0">
                  <h3 id="settingsCloudConflictTitle" class="text-xs font-bold text-amber-200">{translateText('Cloud data changed elsewhere')}</h3>
                  <p class="mt-1 text-[11px] leading-relaxed text-slate-200">
                    {translateText('The shared portfolio has a newer revision. Local changes on this device have not been confirmed as saved to the cloud.')}
                  </p>
                  <p class="mt-1 text-[11px] leading-relaxed text-slate-400">
                    {translateText("Export a JSON backup before pulling. Pulling replaces this device's local portfolio; reconcile any needed changes from the backup afterward. No financial changes are merged automatically.")}
                  </p>
                </div>
              </div>
              <p class="text-[11px] text-amber-100">{translateText("Pull cloud replaces this device's local portfolio with the shared KV cloud snapshot. Changes that have not synced can be lost.")}</p>
              <p class="text-[11px] text-amber-100">{translateText('Export a JSON backup before pulling cloud state or resetting the portfolio.')}</p>

            </section>}
        <div class="settings-panel settings-cloud-recovery-panel border-rose-900/60! bg-rose-950/15! space-y-3">
          <div class="settings-subsection-heading">
            <h3>{translateText('Cloud recovery')}</h3>
            <p>{translateText("Replace this device's local portfolio with the latest shared cloud snapshot. Unsynced local changes can be lost; export a JSON backup first. The app will ask for confirmation before replacing data.")}</p>
          </div>
          <button
            type="button"
            onClick={() => {
              const confirmed = window.confirm(translateText("Pulling cloud will replace this device's local portfolio with the shared KV cloud snapshot. Any changes that have not synced can be lost. Export a JSON backup first if you may need them. Continue?"));
              if (confirmed) void applicationRuntime.sync.syncCloudState('pull', { replaceLocalState: true });
            }}
            aria-label={translateText('Replace local portfolio from cloud')}
            class="min-h-11 rounded border border-rose-800 bg-rose-950/35 px-3 py-2 text-xs font-bold text-rose-100 hover:bg-rose-900/50"
          >{translateText('Replace local portfolio from cloud')}</button>
        </div>
        <div class="settings-panel settings-recovery-panel space-y-3">
          <div class="settings-subsection-heading">
            <h3>{translateText('Backup & import')}</h3>
            <p>{translateText('Export a portable snapshot, or import a validated backup after reviewing its preview and confirming the replacement.')}</p>
          </div>
                      {canManageBackups && <div class="settings-backup-actions grid grid-cols-2 items-stretch gap-2 border-t border-slate-800 pt-3">
              <button
                type="button"
                onClick={() => { void applicationRuntime.sync.exportBackup(); }}
                aria-label={translateText('Export portfolio backup as JSON')}
                title={translateText('Export portfolio state to JSON file')}
                class="settings-backup-action-button h-11 w-full min-w-0 rounded border border-slate-600 bg-slate-800 px-2.5 py-1 text-xs font-bold text-slate-300 transition hover:bg-slate-700 inline-flex items-center justify-center text-center"
              >{translateText('Export')}</button>
              <button
                type="button"
                onClick={() => emitUiEvent('settings:backup-import-request')}
                title={translateText('Validate and confirm a portfolio backup import; cloud sync depends on KV configuration')}
                aria-label={translateText('Import portfolio backup from JSON')}
                class="settings-backup-action-button h-11 w-full min-w-0 rounded border border-rose-800 bg-rose-950/35 px-2.5 py-1 text-xs font-bold text-rose-200 transition hover:bg-rose-900/50 inline-flex items-center justify-center text-center"
              >{translateText('Import')}</button>

            </div>}
                      {canManageBackups && <div class="settings-data-safety-note flex w-full items-start gap-2 rounded-lg border border-amber-900/60 bg-amber-950/20 px-3 py-3 text-[10px] leading-relaxed text-amber-100/90" role="note" aria-label={translateText('Portfolio data safety warning')}>
              <span aria-hidden="true" class="shrink-0 text-sm text-amber-300">⚠</span>
              <p class="min-w-0 font-semibold text-left text-amber-200">{translateText("Export a JSON backup before pulling cloud state or resetting the portfolio.")}</p>
            </div>}
        </div>
        <details class="settings-danger-zone border-rose-900/60! bg-rose-950/15!" open={dangerZoneOpen} onToggle={(event) => setDangerZoneOpen((event.currentTarget as HTMLDetailsElement).open)}>
          <summary>{translateText('Danger zone')}</summary>
          <div class="settings-danger-zone-content">
            <div>
              <h3>{translateText('Reset portfolio data')}</h3>
              <p>{translateText('Reset removes saved portfolio and history data locally and in cloud storage. Broker-held TradeNet records are not deleted and may reappear after refresh.')}</p>
            </div>
                          <button
                type="button"
                onClick={() => { void applicationRuntime.sync.resetWorkspace(); }}
                title={translateText("Reset deletes saved portfolio and history data from this device and KV cloud. TradeNet records held by the broker are not deleted.")}
                aria-label={translateText('Reset local and cloud portfolio data')}
                class="h-10 bg-rose-950/60 hover:bg-rose-900 border border-rose-800 text-rose-300 text-xs font-bold px-2.5 py-1 rounded transition flex items-center justify-center text-center"
              >{translateText('Reset')}</button>
          </div>
        </details>
          </div>
        </details>
      </section>}


    </>
  );
}
