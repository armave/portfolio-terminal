import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadRussianTranslations, setAppLanguage } from '../services/i18n';
import { decodeHtmlEntities, formatQuoteFreshnessSummary, formatQuoteLastFetched, formatQuoteMetadata, formatQuoteProviderName, formatQuoteVolume, formatQuoteTurnover, formatRiskTrigger, formatTrancheDate, formatUSD, formatUSDDisplayValue, getQuoteFreshness, getQuoteLastFetchedAt, summarizeQuoteFreshness } from './formatters';

beforeAll(() => loadRussianTranslations());
afterEach(() => setAppLanguage('en'));

describe('display formatters', () => {
  it('decodes common HTML character entities into plain text', () => {
    expect(decodeHtmlEntities('It&#39;s a test')).toBe("It's a test");
    expect(decodeHtmlEntities('&quot;quoted&quot;')).toBe('"quoted"');
    expect(decodeHtmlEntities('A&amp;B')).toBe('A&B');
    expect(decodeHtmlEntities('&lt;tag&gt;')).toBe('<tag>');
    expect(decodeHtmlEntities('It&#39;s &quot;up&quot; &amp; running &lt;today&gt;')).toBe('It\'s "up" & running <today>');
    expect(decodeHtmlEntities('&#x27;hex&#x27; &#34;decimal&#34; &copy;')).toBe("'hex' \"decimal\" ©");
    expect(decodeHtmlEntities('unknown &notAnEntity; stays encoded')).toBe('unknown &notAnEntity; stays encoded');
  });

  it('formats USD amounts with a dollar symbol and a sign before the symbol', () => {
    expect(formatUSD(1234.5)).toBe('$1,234.50');
    expect(formatUSD('12')).toBe('$12.00');
    expect(formatUSD(-1234.5)).toBe('−$1,234.50');
    expect(formatUSD(Number.NaN)).toBe('$0.00');
  });

  it('adds locale-aware thousands separators to signed currency table values', () => {
    expect(formatUSDDisplayValue('$1234567.89')).toBe('$1,234,567.89');
    expect(formatUSDDisplayValue('+$1234.50')).toBe('+$1,234.50');
    expect(formatUSDDisplayValue('-$1234.50')).toBe('−$1,234.50');
    expect(formatUSDDisplayValue('−$0.01')).toBe('−$0.01');
    expect(formatUSDDisplayValue('—')).toBe('—');
    expect(formatUSDDisplayValue('Not available')).toBe('Not available');

    setAppLanguage('ru');
    expect(formatUSDDisplayValue('$1234567.89')).toMatch(/^\$.*1.*234.*567,89$/);
  });

  it('formats provider-reported daily share volume compactly and omits invalid values', () => {
    expect(formatQuoteVolume(32_176_544)).toBe('32.2M');
    expect(formatQuoteVolume(1234)).toBe('1.2K');
    expect(formatQuoteVolume(0)).toBe('0');
    expect(formatQuoteVolume(null)).toBeNull();
    expect(formatQuoteVolume('1234')).toBeNull();
    expect(formatQuoteVolume(-1)).toBeNull();
    expect(formatQuoteVolume(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('formats provider-reported USD monetary turnover without estimating or inferring currency', () => {
    expect(formatQuoteTurnover(9_100_000_000, 'USD')).toBe('$9.1B');
    expect(formatQuoteTurnover(0, 'USD')).toBe('$0');
    expect(formatQuoteTurnover(9_100_000_000, 'usd')).toBe('$9.1B');
    expect(formatQuoteTurnover(9_100_000_000, 'EUR')).toBeNull();
    expect(formatQuoteTurnover(9_100_000_000)).toBeNull();
    expect(formatQuoteTurnover(null, 'USD')).toBeNull();
    expect(formatQuoteTurnover('9100000000', 'USD')).toBeNull();
    expect(formatQuoteTurnover(-1, 'USD')).toBeNull();
    expect(formatQuoteTurnover(Number.NaN, 'USD')).toBeNull();
    expect(formatQuoteTurnover(Number.POSITIVE_INFINITY, 'USD')).toBeNull();
  });

  it('formats supported tranche date inputs', () => {
    expect(formatTrancheDate('2026-10-20')).toBe('20 Oct');
    expect(formatTrancheDate('7 Jan')).toBe('07Jan');
    expect(formatTrancheDate('New')).toBe('New');
    expect(formatTrancheDate(null)).toBe('New');
  });

  it('formats dates and financial numbers with the selected locale', () => {
    setAppLanguage('ru');
    expect(formatUSD(1234.5)).toMatch(/^\$.*234,50$/);
    expect(formatUSD(-1234.5)).toMatch(/^−\$.*234,50$/);
    expect(formatTrancheDate('2026-10-20')).toMatch(/^20.*окт/i);
    expect(formatTrancheDate('7 Jan')).toContain('янв');
    expect(formatTrancheDate('New')).toBe('Новая');
  });

  it('formats risk trigger context without changing calculations', () => {
    expect(formatRiskTrigger(90, 100)).toBe('Position value $90.00');
    expect(formatRiskTrigger(110, 100)).toBe('Position value $110.00 (already10.0% below trigger)');
    expect(formatRiskTrigger(90, 0)).toBe('Position value $90.00');
  });


  it('classifies quote freshness from provider observation time, not client receipt time', () => {
    const now = 1_800_000_000_000;
    expect(getQuoteFreshness({ quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now - 30_000 } }, now, 60_000)).toBe('fresh');
    expect(getQuoteFreshness({ quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now - 300_000 } }, now, 60_000)).toBe('fresh');
    expect(getQuoteFreshness({ quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now - 300_001 } }, now, 60_000)).toBe('stale');
    expect(getQuoteFreshness({ quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now + 1 } }, now, 60_000)).toBe('stale');
    expect(getQuoteFreshness({ quoteUpdatedAt: now }, now, 60_000)).toBe('unknown');
    expect(getQuoteFreshness({ quoteSource: 'Yahoo' }, now, 60_000)).toBe('unknown');
    expect(getQuoteFreshness({ quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now - 86_400_000, marketState: 'CLOSED' } }, now, 60_000)).toBe('delayed');
    expect(getQuoteFreshness({}, now, 60_000)).toBe('unavailable');
  });

  it('does not promote indicative, delayed, stale, or unknown provider observations to fresh', () => {
    const now = 1_800_000_000_000;
    expect(getQuoteFreshness({
      quoteSource: 'Yahoo',
      quoteUpdatedAt: now,
      quoteDetails: { sourceTimestamp: now, freshness: 'indicative', delayClass: 'indicative' }
    }, now)).toBe('unknown');
    expect(getQuoteFreshness({
      quoteSource: 'Yahoo',
      quoteUpdatedAt: now,
      quoteDetails: { sourceTimestamp: now, freshness: 'delayed', delayClass: 'delayed' }
    }, now)).toBe('delayed');
    expect(getQuoteFreshness({
      quoteSource: 'Yahoo',
      quoteUpdatedAt: now,
      quoteDetails: { sourceTimestamp: now, freshness: 'stale', delayClass: 'live' }
    }, now)).toBe('stale');
    expect(getQuoteFreshness({
      quoteSource: 'Finnhub',
      quoteUpdatedAt: now,
      quoteDetails: { sourceTimestamp: now, freshness: 'unknown', delayClass: 'unknown' }
    }, now)).toBe('unknown');
    expect(getQuoteFreshness({
      quoteSource: 'Yahoo',
      quoteUpdatedAt: now,
      quoteDetails: { sourceTimestamp: now, freshness: 'fresh', delayClass: 'live', cacheStatus: 'stale-fallback' }
    }, now)).toBe('stale');
  });

  it('summarizes freshness across every held position instead of only the latest response', () => {
    const now = 1_800_000_000_000;
    const summary = summarizeQuoteFreshness([
      { quoteSource: 'Yahoo', quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now - 30_000 } },
      { quoteSource: 'Yahoo', quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now - 600_000 } },
      { quoteSource: 'Yahoo', quoteUpdatedAt: now, quoteDetails: { sourceTimestamp: now - 86_400_000, marketState: 'CLOSED' } },
      { quoteSource: 'Twelve Data', quoteUpdatedAt: now },
      {},
      { quoteSource: 'Manual', quoteUpdatedAt: now }
    ], now, 60_000);

    expect(summary).toEqual({
      total: 6,
      fresh: 1,
      stale: 1,
      delayed: 1,
      unknown: 1,
      unavailable: 2
    });
    expect(formatQuoteFreshnessSummary(summary))
      .toBe('Fresh: 1 · Stale: 1 · Delayed: 1 · Time unknown: 1 · Not fetched: 2');
  });

  it('shows application receipt time, never provider observation time, in quote provenance', () => {
    const now = Date.now();
    const providerObservedAt = now - 2 * 60_000;
    const receivedAt = now - 1_000;
    const holding = {
      quoteSource: 'Yahoo',
      quoteUpdatedAt: receivedAt + 30_000,
      quoteDetails: {
        provider: 'Yahoo',
        sourceTimestamp: providerObservedAt,
        receivedAt,
        freshness: 'fresh' as const,
        delayClass: 'live' as const
      }
    };
    const acceptedAt = receivedAt + 30_000;
    const acceptedTime = new Intl.DateTimeFormat('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(acceptedAt);
    expect(getQuoteLastFetchedAt(holding)).toBe(acceptedAt);
    expect(formatQuoteLastFetched(holding)).toBe('Last fetched: ' + acceptedTime);
    expect(formatQuoteMetadata(holding)).toContain('Fresh · Yahoo · Last fetched: ' + acceptedTime);
    expect(formatQuoteMetadata(holding)).not.toContain(new Intl.DateTimeFormat('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(providerObservedAt));
  });

  it('uses nested client receipt time as fallback without exposing sourceTimestamp', () => {
    const receivedAt = Date.now() - 1_000;
    const sourceTimestamp = receivedAt - 60_000;
    const holding = {
      quoteDetails: {
        provider: 'Freedom TradeNet',
        receivedAt,
        sourceTimestamp,
        freshness: 'unknown' as const,
        delayClass: 'unknown' as const
      }
    };
    const receivedText = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(receivedAt);
    const sourceText = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(sourceTimestamp);
    expect(formatQuoteLastFetched(holding)).toBe('Last fetched: ' + receivedText);
    expect(formatQuoteMetadata(holding)).toContain('Unknown · Freedom TradeNet · Last fetched: ' + receivedText);
    expect(formatQuoteMetadata(holding)).not.toContain(sourceText);
  });

  it('returns only provider attribution without freshness or receipt-time details', () => {
    const timestamp = 1_800_000_000_000;
    expect(formatQuoteProviderName({
      quoteSource: 'Yahoo',
      quoteUpdatedAt: timestamp,
      quoteDetails: { provider: 'Fallback provider', receivedAt: timestamp }
    })).toBe('Yahoo');
    expect(formatQuoteProviderName({
      quoteDetails: { provider: 'Freedom TradeNet', receivedAt: timestamp }
    })).toBe('Freedom TradeNet');
    expect(formatQuoteProviderName({ quoteSource: 'Manual' })).toBe('Manual');
    expect(formatQuoteProviderName({ quoteSource: 'Trade input' })).toBe('Trade input');
    expect(formatQuoteProviderName({})).toBe('Source unavailable');
  });

  it('uses the accepted app update time first and nested client receipt only for older records', () => {
    const timestamp = 1_800_000_000_000;
    expect(getQuoteLastFetchedAt({ quoteSource: 'Yahoo', quoteUpdatedAt: timestamp })).toBe(timestamp);
    expect(getQuoteLastFetchedAt({ quoteDetails: { receivedAt: timestamp } })).toBe(timestamp);
    expect(formatQuoteMetadata({ quoteSource: 'Yahoo' })).toBe('Unknown · Yahoo · Last fetched time unavailable');
    expect(formatQuoteLastFetched({ quoteSource: 'Yahoo' })).toBe('Last fetched time unavailable');
    expect(formatQuoteMetadata({})).toBe('Not fetched');
    expect(formatQuoteMetadata({ quoteSource: 'Manual' })).toBe('Manual');
    expect(formatQuoteMetadata({ quoteSource: 'Trade input' })).toBe('Trade input');
  });

  it('can show provider and unknown freshness with a client receipt, but not a provider timestamp', () => {
    const receivedAt = Date.now() - 1_000;
    const holding = {
      quoteDetails: {
        provider: 'Freedom TradeNet',
        receivedAt,
        sourceTimestamp: receivedAt - 60_000,
        freshness: 'unknown' as const,
        delayClass: 'unknown' as const
      }
    };
    expect(formatQuoteMetadata(holding)).toContain('Unknown · Freedom TradeNet · Last fetched:');
    expect(formatQuoteMetadata(holding)).not.toContain(new Date(receivedAt - 60_000).toLocaleString('en-US'));
  });
});
