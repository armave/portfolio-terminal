import { useBreakevenText } from '../ui/uiStateStore';
import { getAppLanguage } from '../services/i18n';
import { translateMarginText } from './marginCopy';
import { PortfolioHeaderMetric, getHeaderBreakevenValue } from './PortfolioHeaderMetric';

export function MarginScenarioOutlook() {
  const breakevenText = useBreakevenText();
  const language = getAppLanguage();

  return (
    <section id="tickerScenarioOutlook" class="ticker-scenario-outlook" aria-label={translateMarginText('Target-sale scenario', language)}>
      <div class="ticker-scenario-outlook__header">
        <h2 class="portfolio-section-heading">{translateMarginText('Target-sale scenario', language)}</h2>
        <p>{translateMarginText('This is a target-sale scenario horizon, not current margin risk or net-P&L breakeven.', language)}</p>
      </div>
      <div class="portfolio-header-kpis text-center">
        <PortfolioHeaderMetric
          metric="carry-break-even"
          label={translateMarginText('Time to balance floor', language)}
          value={getHeaderBreakevenValue(breakevenText)}
          valueId="daysToBreakeven"
          valueTitle={translateMarginText('Estimated time until target-sale balance breaches the configured floor', language)}
          valueClass="is-carry"
          detail={translateMarginText('At configured target prices, after modeled sell commission and daily margin interest.', language)}
        />
      </div>
    </section>
  );
}