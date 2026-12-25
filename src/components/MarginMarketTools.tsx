import { useCallback, useEffect, useState } from 'preact/hooks';
import { getMarketDepthAvailability, isMarketDepthDisabled, subscribeMarketSessionStatus, type MarketDepthAvailability } from '../services/marketSessionStatus';
import { getAppLanguage, translateText } from '../services/i18n';
import { emitUiEvent } from '../ui/uiEventBus';
import { InfoTooltip } from './InfoTooltip';
import { BoardExternalLinks } from './BoardExternalLinks';
import { useSharedUiClock } from '../ui/useSharedUiClock';

export function MarginMarketTools({ ticker, isAdmin }: { ticker?: string; isAdmin: boolean }) {
  const language = getAppLanguage();
  const [marketDepthAvailability, setMarketDepthAvailability] = useState<MarketDepthAvailability>(() => getMarketDepthAvailability());
  const refreshMarketSession = useCallback(
    () => setMarketDepthAvailability(getMarketDepthAvailability()),
    []
  );
  const marketSessionClock = useSharedUiClock(30_000);
  useEffect(() => subscribeMarketSessionStatus(refreshMarketSession), [refreshMarketSession]);
  useEffect(() => {
    refreshMarketSession();
  }, [marketSessionClock, refreshMarketSession]);
  const reviewLabel = ticker ? 'AI Risk Review' : 'AI Portfolio Review';
  const reviewTitle = ticker
    ? 'Review recent news and margin-position risks with Gemini'
    : 'Review recent news and risk across all margin positions with Gemini';
  const hasMarketDepthAction = Boolean(ticker && isAdmin);
  const marketDepthEnabled = !isMarketDepthDisabled(marketDepthAvailability);
  const marketDepthStatusLabel = marketDepthAvailability === 'checking'
    ? 'Checking market…'
    : marketDepthAvailability === 'closed'
      ? 'Market Closed'
      : marketDepthAvailability === 'unavailable'
        ? 'Market status unavailable'
        : null;
  const marketToolsGridClass = (twoUp: boolean): string =>
    `market-tools-grid${twoUp ? ' market-tools-grid--two-up' : ''}${ticker ? ' [&_button]:min-h-11' : ''}`;

  const buyMoreAction = (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--buy"
        aria-label={translateText('Simulate Buy', language)}
        onClick={() => emitUiEvent('scenario:buy-more-request', ticker ? { ticker } : {})}>
        <span class="market-tool-icon" aria-hidden="true">⇧</span>
        <span class="market-tool-copy"><strong>{translateText('Simulate Buy', language)}</strong></span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText('Simulate Buy', language)} align="end">
          {translateText('Preview average entry, P&L and margin impact. No order is placed.', language)}
        </InfoTooltip>
      </span>
    </div>
  );

  const compareExitsAction = (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--exit"
        aria-label={translateText('Compare Exits', language)}
        onClick={() => emitUiEvent('scenario:exit-comparison-request', ticker ? { ticker } : {})}>
        <span class="market-tool-icon" aria-hidden="true">⇄</span>
        <span class="market-tool-copy"><strong>{translateText('Compare Exits', language)}</strong></span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText('Compare Exits', language)} align="end">
          {translateText('Compare hypothetical exit dates, prices and net proceeds.', language)}
        </InfoTooltip>
      </span>
    </div>
  );

  const intelligenceAction = (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--ai"
        aria-label={translateText(reviewLabel, language)}
        onClick={() => emitUiEvent('margin:intelligence-request', ticker ? { ticker } : {})}>
        <span class="market-tool-icon" aria-hidden="true">✦</span>
        <span class="market-tool-copy"><strong>{translateText(reviewLabel, language)}</strong></span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText(reviewLabel, language)} align="end">
          {translateText(reviewTitle, language)}
        </InfoTooltip>
      </span>
    </div>
  );

  const marketDepthAction = hasMarketDepthAction && ticker ? (
    <div class="relative min-w-0 w-full">
      <button type="button" class="market-tool-card market-tool-card--depth"
        aria-label={marketDepthEnabled
          ? translateText('Market Depth for {ticker}', language).replace('{ticker}', ticker)
          : `${translateText('Market Depth for {ticker}', language).replace('{ticker}', ticker)}: ${translateText(marketDepthStatusLabel || 'Market status unavailable', language)}`}
        disabled={!marketDepthEnabled}
        onClick={() => {
          if (!marketDepthEnabled) return;
          emitUiEvent('market:depth-request', { ticker });
        }}>
        <span class="market-tool-icon" aria-hidden="true">▤</span>
        <span class="market-tool-copy">
          <strong>{translateText('Live Order Book', language)}</strong>
          {!marketDepthEnabled && marketDepthStatusLabel && (
            <span>{translateText(marketDepthStatusLabel, language)}</span>
          )}
        </span>
        <span class="market-tool-affordance" aria-hidden="true">↗</span>
      </button>
      <span class="absolute right-1 bottom-1 z-10">
        <InfoTooltip label={translateText('Live Order Book', language)} align="end">
          {translateText('Inspect live TradeNet bids and asks. Read-only.', language)}
        </InfoTooltip>
      </span>
    </div>
  ) : null;

  return (
    <div class="portfolio-market-tools" role="group" aria-label={translateText('Portfolio actions', language)}>
      <header class="market-tools-header">
        <div class="market-tools-header-copy">
          <span class="market-tools-kicker">{translateText('MARKET TOOLS', language)}</span>
        </div>
      </header>

      <section class="market-tools-section market-tools-section--scenario" aria-label={translateText('SCENARIO PLANNING', language)}>
        <h3 class="market-tools-section-title">{translateText('SCENARIO PLANNING', language)}</h3>
        <div class={marketToolsGridClass(true)}>
          {buyMoreAction}
          {compareExitsAction}
        </div>
      </section>

      <section
        class={`market-tools-section market-tools-section--intelligence${hasMarketDepthAction ? '' : ' market-tools-section--single-action'}${ticker ? '' : ' market-tools-section--portfolio'}`}
        aria-label={translateText('MARKET INTELLIGENCE', language)}
      >
        <h3 class="market-tools-section-title">{translateText('MARKET INTELLIGENCE', language)}</h3>
        <div class={marketToolsGridClass(hasMarketDepthAction)}>
          {intelligenceAction}
          {marketDepthAction}
        </div>
      </section>

      {ticker && (
        <div class="market-tools-external" aria-label={translateText('External market research links', language)}>
          <span class="market-tools-section-title">{translateText('EXTERNAL RESEARCH', language)}</span>
          <div class="market-links-group">
            <BoardExternalLinks />
          </div>
        </div>
      )}
    </div>
  );
}