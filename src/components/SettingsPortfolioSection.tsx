import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import { getAppLanguage, translateText } from '../services/i18n';
import { InfoTooltip } from './InfoTooltip';
import { InfoDisclosure } from './InfoDisclosure';
import { toPortfolioSettings, type PortfolioSettingsFormValues } from './settingsPresentation';

interface SettingsPortfolioSectionProps {
  canEditPortfolioSettings: boolean;
  portfolioSettingValues: PortfolioSettingsFormValues;
  setPortfolioSettingValues: (value: PortfolioSettingsFormValues | ((current: PortfolioSettingsFormValues) => PortfolioSettingsFormValues)) => void;
  portfolioSettingsDirty: boolean;
  onCancelChanges: () => void;
  portfolioPlanningOpen: boolean;
  setPortfolioPlanningOpen: (open: boolean) => void;
}

export function SettingsPortfolioSection({ canEditPortfolioSettings, portfolioSettingValues, setPortfolioSettingValues, portfolioSettingsDirty, onCancelChanges, portfolioPlanningOpen, setPortfolioPlanningOpen }: SettingsPortfolioSectionProps) {
  const applicationRuntime = useApplicationRuntime();
  return (
    <>
      {canEditPortfolioSettings && <section id="settings-portfolio-section" class="settings-section" aria-labelledby="settingsPortfolioTitle">
        <div class="settings-section-heading flex items-center gap-2">
          <h2 id="settingsPortfolioTitle">{translateText('Portfolio planning settings')}</h2>
          <InfoTooltip label={translateText('Portfolio planning settings', getAppLanguage())}>{translateText('Configure app-side planning guardrails and defaults for newly observed broker positions.', getAppLanguage())}</InfoTooltip>
        </div>
        <details
          class="settings-panel space-y-3"
          open={portfolioPlanningOpen}
          onToggle={(event) => setPortfolioPlanningOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary class="cursor-pointer text-xs font-semibold text-cyan-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
            {translateText('Planning controls')}
          </summary>
          <div class="space-y-3">
          <InfoDisclosure label={translateText('Planning notes', getAppLanguage())} className="mb-1">
            <div class="space-y-1">
              <p>{translateText('These are application planning settings, not broker-reported limits or liquidation guarantees. Broker rules remain separate below.')}</p>
              <p>{translateText('Planning defaults do not modify existing lots, cost basis, journal entries, or broker records.')}</p>
            </div>
          </InfoDisclosure>
          <form id="portfolioSettingsForm" class="settings-rules-form space-y-3" onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget as HTMLFormElement;
            if (!form.reportValidity()) return;
            void applicationRuntime.sync.savePortfolioSettings(toPortfolioSettings(portfolioSettingValues));
          }}>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div class="settings-field-group-heading">{translateText('Portfolio risk guardrails')}</div>
              <div class="flex flex-col gap-1 text-xs text-slate-300">
                <div class="flex items-center gap-1">
                  <label for="portfolioMinimumRemainingBalanceUsd">{translateText('Minimum post-sale account balance (USD)')}</label>
                  <InfoTooltip label={translateText('Minimum post-sale account balance (USD)', getAppLanguage())}>{translateText('The horizon uses your PT, net sale proceeds after sell commission, and daily margin interest—not net-P&L breakeven.', getAppLanguage())}</InfoTooltip>
                </div>
                <input id="portfolioMinimumRemainingBalanceUsd" type="number" step="1" min="-1000000" max="1000000" required value={portfolioSettingValues.breakevenMinimumRemainingBalanceUsd}
                  onInput={(event) => setPortfolioSettingValues(current => ({ ...current, breakevenMinimumRemainingBalanceUsd: (event.currentTarget as HTMLInputElement).value }))}
                  class="h-9 rounded border border-slate-700 bg-slate-900 px-2 text-sm text-slate-100"  {...nonAuthFieldProps}/>
              </div>
              <label class="flex flex-col gap-1 text-xs text-slate-300">
                {translateText('Buy More minimum equity (%)')}
                <input type="number" step="0.5" min="0" max="100" required value={portfolioSettingValues.buyMoreMinimumEquityPercent}
                  onInput={(event) => setPortfolioSettingValues(current => ({ ...current, buyMoreMinimumEquityPercent: (event.currentTarget as HTMLInputElement).value }))}
                  class="h-9 rounded border border-slate-700 bg-slate-900 px-2 text-sm text-slate-100"  {...nonAuthFieldProps}/>
              </label>
              <label class="flex flex-col gap-1 text-xs text-slate-300">
                {translateText('Buy More maintenance reserve (percentage points)')}
                <input type="number" step="0.5" min="0" max="100" required value={portfolioSettingValues.buyMoreMaintenanceReservePercent}
                  onInput={(event) => setPortfolioSettingValues(current => ({ ...current, buyMoreMaintenanceReservePercent: (event.currentTarget as HTMLInputElement).value }))}
                  class="h-9 rounded border border-slate-700 bg-slate-900 px-2 text-sm text-slate-100"  {...nonAuthFieldProps}/>
              </label>
              <label class="flex flex-col gap-1 text-xs text-slate-300">
                {translateText('Account equity health reference (%)')}
                <input type="number" step="0.5" min="1" max="100" required value={portfolioSettingValues.accountEquityHealthReferencePercent}
                  onInput={(event) => setPortfolioSettingValues(current => ({ ...current, accountEquityHealthReferencePercent: (event.currentTarget as HTMLInputElement).value }))}
                  class="h-9 rounded border border-slate-700 bg-slate-900 px-2 text-sm text-slate-100"  {...nonAuthFieldProps}/>
              </label>
              <div class="settings-field-group-heading">{translateText('New-position defaults')}</div>
              <label class="flex flex-col gap-1 text-xs text-slate-300">
                {translateText('New margin-position target uplift (%)')}
                <input type="number" step="0.5" min="0" max="200" required value={portfolioSettingValues.defaultMarginTargetUpsidePercent}
                  onInput={(event) => setPortfolioSettingValues(current => ({ ...current, defaultMarginTargetUpsidePercent: (event.currentTarget as HTMLInputElement).value }))}
                  class="h-9 rounded border border-slate-700 bg-slate-900 px-2 text-sm text-slate-100"  {...nonAuthFieldProps}/>
              </label>
              <label class="flex flex-col gap-1 text-xs text-slate-300">
                {translateText('Default funding for new broker positions')}
                <select value={portfolioSettingValues.defaultActiveTrancheType}
                  onChange={(event) => setPortfolioSettingValues(current => ({ ...current, defaultActiveTrancheType: (event.currentTarget as HTMLSelectElement).value as 'cash' | 'margin' }))}
                  class="h-9 rounded border border-slate-700 bg-slate-900 px-2 text-sm text-slate-100" {...nonAuthFieldProps}>
                  <option value="margin">{translateText('Margin')}</option>
                  <option value="cash">{translateText('Cash')}</option>
                </select>
              </label>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
              <span class={portfolioSettingsDirty ? 'text-xs font-semibold text-amber-200' : 'text-xs font-semibold text-emerald-300'} role="status">
                {translateText(portfolioSettingsDirty ? 'Unsaved changes' : 'All portfolio settings saved.')}
              </span>
              <div class="flex flex-wrap gap-2">
                <button type="button" disabled={!portfolioSettingsDirty} onClick={() => { void applicationRuntime.sync.resetPortfolioSettings(); }} class="min-h-11 rounded border border-slate-700 px-3 text-xs text-slate-300 disabled:opacity-40">
                  {translateText('Restore portfolio defaults')}
                </button>
                <button type="button" disabled={!portfolioSettingsDirty} onClick={onCancelChanges} class="min-h-11 rounded border border-slate-700 px-3 text-xs text-slate-300 disabled:opacity-40">
                  {translateText('Cancel changes')}
                </button>
                <button type="submit" disabled={!portfolioSettingsDirty} class="min-h-11 rounded bg-cyan-700 px-3 text-xs font-semibold text-white disabled:opacity-40">
                  {translateText('Save portfolio settings')}
                </button>
              </div>
            </div>
          </form>
        </div>
        </details>
      </section>}


    </>
  );
}
