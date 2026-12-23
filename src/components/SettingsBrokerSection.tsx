import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import { getAppLanguage, translateText } from '../services/i18n';
import { InfoTooltip } from './InfoTooltip';
import { readBrokerRulesFormValues, type BrokerRulesFormValues } from './settingsPresentation';

interface SettingsBrokerSectionProps {
  canEditBrokerRules: boolean;
  ruleValues: BrokerRulesFormValues;
  brokerRulesDirty: boolean;
  onCancelChanges: () => void;
  brokerRulesOpen: boolean;
  setBrokerRulesOpen: (open: boolean) => void;
  updateRuleValue: (field: keyof BrokerRulesFormValues, value: string) => void;
  stopOutInputRef: { current: HTMLInputElement | null };
  updateStopOutValidity: () => void;
}

export function SettingsBrokerSection({ canEditBrokerRules, ruleValues, brokerRulesDirty, onCancelChanges, brokerRulesOpen, setBrokerRulesOpen, updateRuleValue, stopOutInputRef, updateStopOutValidity }: SettingsBrokerSectionProps) {
  const applicationRuntime = useApplicationRuntime();
  return (
    <>
      {canEditBrokerRules && <section id="settings-broker-section" class="settings-section" aria-labelledby="settingsBrokerSectionTitle">
        <div class="settings-section-heading flex items-center gap-2">
          <h2 id="settingsBrokerSectionTitle">{translateText('Broker & Trading Model')}</h2>
          <InfoTooltip label={translateText('Broker & Trading Model', getAppLanguage())}>{translateText('These assumptions affect modeled financing, margin thresholds, and commissions. Confirm values with your broker.', getAppLanguage())}</InfoTooltip>
        </div>
              <details
        class="settings-panel settings-broker-rules space-y-3"
        open={brokerRulesOpen}
        onToggle={(event) => setBrokerRulesOpen((event.currentTarget as HTMLDetailsElement).open)}
      >
        <summary class="cursor-pointer justify-center text-xs font-bold text-slate-300 hover:text-cyan-300">
          Broker Rules
        </summary>
        <div class="mt-3">
          <form id="brokerRulesForm" onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget as HTMLFormElement;
            updateStopOutValidity();
            if (!form.reportValidity()) return;
            const values = readBrokerRulesFormValues(form, ruleValues);
            void applicationRuntime.sync.saveBrokerRules(values);
          }} class="settings-rules-form space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2" role="status" aria-live="polite">
              <span class={brokerRulesDirty ? 'text-[11px] font-semibold text-amber-200' : 'text-[11px] font-semibold text-emerald-300'}>
                {translateText(brokerRulesDirty ? 'Unsaved changes' : 'All broker assumptions saved.')}
              </span>
              <span class="text-[10px] text-slate-500">
                {translateText(brokerRulesDirty ? 'Save to apply these assumptions.' : 'Broker assumptions are saved in this browser.')}
              </span>
            </div>
            <div class="flex items-center gap-1">
              <p class="text-[10px] uppercase tracking-wider text-slate-500">Margin and commission rules (USD)</p>
              <InfoTooltip label={translateText('Margin and commission rules (USD)', getAppLanguage())}>{translateText('These browser-stored assumptions affect modeled financing and transaction costs. Confirm every value with your broker; they are not live broker-reported requirements.', getAppLanguage())}</InfoTooltip>
            </div>
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              <div class="settings-field-group-heading">{translateText('Broker financing & rollover')}</div>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Annual margin rate (%)
                <input
                  id="annualMarginRateInput"
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  required
                  inputMode="decimal"
                  value={ruleValues.annualRate}
                  onInput={(e) => updateRuleValue('annualRate', (e.target as HTMLInputElement).value)}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}/>
              </label>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Interest day-count
                <select
                  id="interestDayCountInput"
                  value={ruleValues.dayCountBasis}
                  onChange={(e) => updateRuleValue('dayCountBasis', (e.target as HTMLSelectElement).value)}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}>
                  <option value="365">365 days</option>
                  <option value="360">360 days</option>
                </select>
              </label>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Rollover time (Asia/Yerevan)
                <input
                  id="rolloverTimeInput"
                  type="time"
                  required
                  value={ruleValues.rolloverTime}
                  onInput={(e) => updateRuleValue('rolloverTime', (e.target as HTMLInputElement).value)}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}/>
              </label>
              <div class="settings-field-group-heading">{translateText('Margin risk thresholds')}</div>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Maintenance equity (%)
                <input
                  id="maintenanceMarginInput"
                  type="number"
                  min="0"
                  max="99.99"
                  step="0.01"
                  required
                  inputMode="decimal"
                  value={ruleValues.maintenanceMargin}
                  onInput={(e) => {
                    updateRuleValue('maintenanceMargin', (e.target as HTMLInputElement).value);
                    updateStopOutValidity();
                  }}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}/>
              </label>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Stop-out equity (%)
                <input
                  ref={stopOutInputRef}
                  id="stopOutRatioInput"
                  type="number"
                  min="0"
                  max="99.99"
                  step="0.01"
                  required
                  inputMode="decimal"
                  value={ruleValues.stopOutRatio}
                  onInput={(e) => {
                    updateRuleValue('stopOutRatio', (e.target as HTMLInputElement).value);
                    updateStopOutValidity();
                  }}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}/>
              </label>

              <div class="settings-field-group-heading">{translateText('Trading commissions')}</div>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Commission / share ($)
                <input
                  id="commissionPerShareInput"
                  type="number"
                  min="0"
                  step="0.001"
                  required
                  inputMode="decimal"
                  value={ruleValues.commPerShare}
                  onInput={(e) => updateRuleValue('commPerShare', (e.target as HTMLInputElement).value)}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}/>
              </label>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Commission by value (%)
                <input
                  id="commissionVolumeInput"
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  required
                  inputMode="decimal"
                  value={ruleValues.commVolumePct}
                  onInput={(e) => updateRuleValue('commVolumePct', (e.target as HTMLInputElement).value)}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}/>
              </label>
              <label class="flex flex-col gap-1 text-[10px] text-slate-400">
                Min comm. / order ($)
                <input
                  id="minimumCommissionInput"
                  type="number"
                  min="0"
                  step="0.01"
                  required
                  inputMode="decimal"
                  value={ruleValues.minCommOrder}
                  onInput={(e) => updateRuleValue('minCommOrder', (e.target as HTMLInputElement).value)}
                  class="bg-slate-900 border border-slate-700 rounded px-2 py-1.5 text-xs text-white"
                 {...nonAuthFieldProps}/>
              </label>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={!brokerRulesDirty}
                class="min-h-11 min-w-11 rounded bg-cyan-800 px-3 py-1.5 text-xs font-bold text-cyan-100 hover:bg-cyan-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Save rules
              </button>
              <button
                type="button"
                onClick={onCancelChanges}
                disabled={!brokerRulesDirty}
                class="min-h-11 rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {translateText('Cancel changes')}
              </button>
              <button
                id="resetBrokerRulesButton"
                type="button"
                onClick={() => { void applicationRuntime.sync.resetBrokerRules(); }}
                class="min-h-11 min-w-11 rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
              >
                Restore defaults
              </button>
              <span class="text-[10px] text-slate-500">
                Saved in this browser. Confirm rates with your broker.
              </span>
            </div>
          </form>
        </div>
      </details>
      </section>}


    </>
  );
}
