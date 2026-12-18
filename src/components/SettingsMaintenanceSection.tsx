import { getActivePortfolioStorageScope } from '../services/storage';
import { translateText } from '../services/i18n';
import type { AuthUser } from '../services/api';
import type { ComponentChildren } from 'preact';
import { PwaUpdateStatus } from './PwaUpdateStatus';
import { MarginDigestSecurityPanel } from './MarginDigestSecurityPanel';

interface SettingsMaintenanceSectionProps {
  account: AuthUser | null;
  LoadedDeviceCheckSummary?: typeof import('./DeviceCheckSummary').DeviceCheckSummary;
  deviceCheckLoadFailed: boolean;
  advancedMaintenanceOpen: boolean;
  setAdvancedMaintenanceOpen: (open: boolean) => void;
  methodologyHelpOpen: boolean;
  setMethodologyHelpOpen: (open: boolean) => void;
  methodologyPanel: ComponentChildren;
}

export function SettingsMaintenanceSection({ account, LoadedDeviceCheckSummary, deviceCheckLoadFailed, advancedMaintenanceOpen, setAdvancedMaintenanceOpen, methodologyHelpOpen, setMethodologyHelpOpen, methodologyPanel }: SettingsMaintenanceSectionProps) {
  return (
    <>
      <section id="settings-maintenance-section" class="settings-section" aria-labelledby="settingsMaintenanceTitle">
        <div class="settings-section-heading">
          <h2 id="settingsMaintenanceTitle">{translateText('Diagnostics & Maintenance')}</h2>
          <p>{translateText('Check device health and application updates. Advanced encryption maintenance remains administrator-only.')}</p>
        </div>
        <PwaUpdateStatus />
        {LoadedDeviceCheckSummary
          ? <LoadedDeviceCheckSummary storageScope={getActivePortfolioStorageScope()} getActiveStorageScope={getActivePortfolioStorageScope} />
          : <p class="text-xs text-slate-500" role="status">{translateText(
            deviceCheckLoadFailed ? 'Device diagnostics could not be loaded.' : 'Loading device diagnostics…'
          )}</p>}
        {account?.role === 'admin' && <details
          class="settings-subsection settings-maintenance-advanced"
          open={advancedMaintenanceOpen}
          onToggle={(event) => setAdvancedMaintenanceOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>{translateText('Advanced maintenance')}</summary>
          <div class="pt-3">
            {advancedMaintenanceOpen && <MarginDigestSecurityPanel currentUserId={account.id} />}
          </div>
        </details>}
      </section>

      <section id="settings-help-section" class="settings-section" aria-labelledby="settingsHelpTitle">
        <div class="settings-section-heading">
          <h2 id="settingsHelpTitle">{translateText('Methodology & Help')}</h2>
          <p>{translateText('Understand how portfolio metrics are calculated, what data sources support them, and where model limitations apply.')}</p>
        </div>
        <details
          class="settings-subsection"
          open={methodologyHelpOpen}
          onToggle={(event) => setMethodologyHelpOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>{translateText('Metric methodology and data notes')}</summary>
          <div class="pt-3">{methodologyPanel}</div>
        </details>
      </section>
    </>
  );
}
