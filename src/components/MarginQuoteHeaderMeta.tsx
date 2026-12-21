import { usePortfolioSelector } from '../store/portfolioStore';
import { formatQuoteLastFetched, getQuoteFreshness } from '../utils/formatters';
import { useQuoteRefreshInterval } from '../ui/useQuoteRefreshInterval';
import { getAppLanguage, translateText } from '../services/i18n';
import { getUsableMarketPrice } from '../domain/quotePrice';
import { QuoteVolumeBadge } from './QuoteVolumeBadge';

export function MarginQuoteHeaderMeta({ ticker }: { ticker: string }) {
  const position = usePortfolioSelector((state) => state.positions?.[ticker] ?? null);
  if (!position) return null;

  return (
    <span class="ticker-quote-header-meta" role="group" aria-label={translateText('Ticker market data', getAppLanguage())}>
      <QuoteVolumeBadge
        volumeValue={position.quoteDetails?.volumeValue}
        currency={position.quoteDetails?.currency}
        lastTradeTime={position.quoteDetails?.lastTradeTime}
        serverTime={position.quoteDetails?.serverTime}
        isAdmin
      />
    </span>
  );
}

export function MarginQuoteProvenancePopover({ ticker, open }: { ticker: string; open: boolean }) {
  const position = usePortfolioSelector((state) => state.positions?.[ticker] ?? null);
  const refreshIntervalMs = useQuoteRefreshInterval();
  if (!position) return null;

  const usableMarketPrice = getUsableMarketPrice(position.currentPrice);
  const freshness = usableMarketPrice === null
    ? 'unavailable'
    : getQuoteFreshness(position, Date.now(), refreshIntervalMs);
  const language = getAppLanguage();
  const isManualQuote = position.quoteSource === 'Manual' || position.quoteSource === 'Trade input';
  const provider = isManualQuote ? undefined : position.quoteSource || position.quoteDetails?.provider;
  const hasSuccessfulReceipt = (typeof position.quoteUpdatedAt === 'number' && Number.isSafeInteger(position.quoteUpdatedAt) && position.quoteUpdatedAt > 0) ||
    (typeof position.quoteDetails?.receivedAt === 'number' && Number.isSafeInteger(position.quoteDetails.receivedAt) && position.quoteDetails.receivedAt > 0);
  const freshnessLabel = isManualQuote
    ? 'Not fetched'
    : freshness === 'fresh'
      ? 'Fresh'
      : freshness === 'stale'
        ? 'Stale'
        : freshness === 'delayed'
          ? 'Delayed'
          : freshness === 'unknown' || (freshness === 'unavailable' && (provider || hasSuccessfulReceipt))
            ? 'Unknown'
            : 'Not fetched';
  const providerLabel = isManualQuote
    ? translateText('Manual / trade price', language)
    : provider || translateText('Source unavailable', language);
  const lastFetchedLabel = isManualQuote
    ? translateText('Last fetched time unavailable', language)
    : formatQuoteLastFetched(position);

  return (
    <div
      id="marginQuoteProvenancePopover"
      class="ticker-quote-header-meta__popover"
      data-freshness={freshness}
      hidden={!open}
      role="tooltip"
      aria-label={translateText('Quote status', language) + ': ' + translateText(freshnessLabel, language)}
    >
      <span><strong>{translateText('Provider', language)}</strong><span>{providerLabel}</span></span>
      <span><strong>{translateText('Freshness', language)}</strong><span>{translateText(freshnessLabel, language)}</span></span>
      <span class="ticker-quote-header-meta__last-fetched">{lastFetchedLabel}</span>
    </div>
  );
}