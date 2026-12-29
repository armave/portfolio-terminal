import { getAppLanguage, translateText } from '../services/i18n';
import { InfoTooltip } from './InfoTooltip';

export function BrokerScenarioCapacityNotice() {
  const language = getAppLanguage();
  return (
    <aside
      role="note"
      aria-label={translateText('Broker capacity notice', language)}
      class="rounded-lg border border-slate-800 bg-slate-900/40 px-3 py-2.5"
    >
      <div class="flex items-center gap-2">
        <p class="text-[10px] font-semibold uppercase tracking-wide text-slate-300">
          {translateText('Broker capacity not verified', language)}
        </p>
        <InfoTooltip label={translateText('Broker capacity not verified', language)}>
          {translateText('Broker account buying power and instrument buy/sell quantity limits are not connected to this preview. Results remain app-side estimates; no broker order is placed.', language)}
        </InfoTooltip>
      </div>
    </aside>
  );
}
