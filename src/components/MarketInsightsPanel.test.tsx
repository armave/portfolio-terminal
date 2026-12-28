import { readFileSync } from 'node:fs';

function readMarketInsightsSource(): string {
  return [
    './MarketInsightsPanel.tsx',
    './MarketInsightsLoadingSkeleton.tsx',
    './MarketInsightsNewsSection.tsx',
    './MarketInsightsFundamentalsSection.tsx',
    './MarketInsightsAnalystsSection.tsx',
    './MarketInsightsCalendarSection.tsx',
    './MarketInsightsSentimentSection.tsx',
    './marketInsightsPresentation.ts'
  ].map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
}
import { describe, expect, it } from 'vitest';
import { formatRelativeTime } from '../utils/relativeTime';
import type { YahooDeepStockData } from '../services/yahooDeepDataContracts';
import {
  createMarketInsightsAnalystsViewModel,
  createMarketInsightsFundamentalsViewModel
} from './marketInsightsPresentation';
import {
  formatNewsRelativeTime,
  getClosestDatedMarketEvents,
  getSafeNewsArticleUrl,
  getStocktwitsCashtags,
  getVisibleStocktwitsMessages,
  hasStocktwitsCommentary,
  isBearishStocktwitsMessage,
  isStandaloneStocktwitsMessage
} from '../features/quotes/marketInsightsContent';

import {
  formatMarketEventDate,
  marketEventLabel,
  marketEventTimingLabel
} from '../features/quotes/marketEventPresentation';

describe('market event presentation', () => {
  it('uses the source Russian event glossary and English labels without rewriting terms', () => {
    expect(marketEventLabel('Upcoming and recent events', 'ru')).toBe('Предстоящие и недавние события');
    expect(marketEventLabel('Corporate actions', 'ru')).toBe('Корпоративные действия');
    expect(marketEventLabel('Apply split to eligible portfolio lots', 'ru')).toBe('Применить дробление к подходящим лотам портфеля');
    expect(marketEventLabel('Before market', 'en')).toBe('Before market');
  });

  it('translates market timing labels and safely falls back for unknown timing', () => {
    expect(marketEventTimingLabel('before_market', 'ru')).toBe('До открытия рынка');
    expect(marketEventTimingLabel('after_market', 'ru')).toBe('После закрытия рынка');
    expect(marketEventTimingLabel('during_market', 'ru')).toBe('Во время торгов');
    expect(marketEventTimingLabel('other', 'ru')).toBe('Время неизвестно');
  });

  it('formats valid ISO event dates in the selected locale and preserves invalid provider values', () => {
    const value = '2026-11-11';
    const expected = new Date(value + 'T00:00:00.000Z').toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC'
    });
    expect(formatMarketEventDate(value, 'en')).toBe(expected);
    expect(formatMarketEventDate('not-a-date', 'ru')).toBe('not-a-date');
  });
});

describe('Market Insights tab keyboard wiring', () => {
  it('registers one bubbling key handler on the tablist, not each tab', () => {
    const source = readMarketInsightsSource();
    expect(source.match(/onKeyDown={handleTabKeyDown}/g) ?? []).toHaveLength(1);
    expect(source).toContain('id="marketInsightsTabs"');
  });
});

describe('formatNewsRelativeTime', () => {
  it('converts positive provider Unix seconds into relative time', () => {
    const now = 1_800_000_000_000;
    expect(formatNewsRelativeTime(1_799_999_940, now)).toBe(formatRelativeTime(1_799_999_940_000, now));
    expect(formatNewsRelativeTime('1799999940', now)).toBe(formatRelativeTime(1_799_999_940_000, now));
  });

  it('shows unknown time instead of interpreting missing values as the Unix epoch', () => {
    const now = 1_800_000_000_000;
    for (const value of [null, undefined, '', '   ', 0, -1, Number.NaN, 'not-a-time', true]) {
      expect(formatNewsRelativeTime(value, now)).toBe('Time unknown');
    }
  });
});

describe('getStocktwitsCashtags', () => {
  it('returns unique ticker cashtags in uppercase', () => {
    expect(getStocktwitsCashtags('Watching $aapl and $MSFT; $AAPL again')).toEqual(['AAPL', 'MSFT']);
  });

  it('returns no tickers when a message has no cashtags', () => {
    expect(getStocktwitsCashtags('Market is choppy today')).toEqual([]);
  });

  it('safely handles malformed message bodies', () => {
    expect(getStocktwitsCashtags(null)).toEqual([]);
    expect(getStocktwitsCashtags(undefined)).toEqual([]);
  });

  it('does not treat ordinary dollar amounts as ticker symbols', () => {
    expect(getStocktwitsCashtags('Bought shares for $125 and waiting')).toEqual([]);
  });
});

describe('hasStocktwitsCommentary', () => {
  it('filters posts containing only ticker symbols and punctuation', () => {
    expect(hasStocktwitsCommentary('$AAPL')).toBe(false);
    expect(hasStocktwitsCommentary('$AAPL $MSFT')).toBe(false);
    expect(hasStocktwitsCommentary('  $aapl, $AAPL!  ')).toBe(false);
  });

  it('keeps posts with commentary alongside a ticker', () => {
    expect(hasStocktwitsCommentary('$AAPL looking bullish')).toBe(true);
    expect(hasStocktwitsCommentary('$MSFT 🚀')).toBe(true);
  });

  it('safely rejects missing or malformed bodies', () => {
    expect(hasStocktwitsCommentary(null)).toBe(false);
    expect(hasStocktwitsCommentary(undefined)).toBe(false);
  });
});


describe('isStandaloneStocktwitsMessage', () => {
  it('keeps original posts without reply metadata', () => {
    expect(isStandaloneStocktwitsMessage({ id: 1, body: '$AAPL bullish' })).toBe(true);
    expect(isStandaloneStocktwitsMessage({ conversation: { parent_message_id: null } })).toBe(true);
  });

  it('filters replies identified by conversation parent or reply fields', () => {
    expect(isStandaloneStocktwitsMessage({ conversation: { parent_message_id: 42 } })).toBe(false);
    expect(isStandaloneStocktwitsMessage({ in_reply_to: 42 })).toBe(false);
    expect(isStandaloneStocktwitsMessage({ reply_to: { id: 42 } })).toBe(false);
  });

  it('rejects malformed messages', () => {
    expect(isStandaloneStocktwitsMessage(null)).toBe(false);
    expect(isStandaloneStocktwitsMessage('message')).toBe(false);
  });
});

describe('isBearishStocktwitsMessage', () => {
  it('filters direct bearish sentiment case-insensitively', () => {
    expect(isBearishStocktwitsMessage({ sentiment: { basic: 'Bearish' } })).toBe(true);
    expect(isBearishStocktwitsMessage({ sentiment: { basic: ' bearish ' } })).toBe(true);
  });

  it('uses entity sentiment when the primary sentiment is absent', () => {
    expect(isBearishStocktwitsMessage({ entities: { sentiment: { basic: 'BEARISH' } } })).toBe(true);
  });

  it('keeps bullish, neutral, unknown, and malformed sentiment values', () => {
    expect(isBearishStocktwitsMessage({ sentiment: { basic: 'Bullish' } })).toBe(false);
    expect(isBearishStocktwitsMessage({ entities: { sentiment: { basic: 'Neutral' } } })).toBe(false);
    expect(isBearishStocktwitsMessage({ body: 'No sentiment label' })).toBe(false);
    expect(isBearishStocktwitsMessage(null)).toBe(false);
  });

  it('matches the sentiment shown by the feed when sources disagree', () => {
    expect(isBearishStocktwitsMessage({
      sentiment: { basic: 'Bullish' },
      entities: { sentiment: { basic: 'Bearish' } }
    })).toBe(false);
  });
});

describe('getVisibleStocktwitsMessages', () => {
  it('shows up to ten recent standalone non-bearish posts', () => {
    const messages = Array.from({ length: 14 }, (_, id) => ({
      id,
      body: id === 0 ? '$AAPL' : id === 1 ? '$AAPL $MSFT' : `Post ${id}`,
      ...(id === 3 ? { in_reply_to: 1 } : {}),
      ...(id === 4 ? { sentiment: { basic: 'Bearish' } } : {}),
      ...(id === 5 ? { entities: { sentiment: { basic: 'bearish' } } } : {})
    }));

    const visible = getVisibleStocktwitsMessages(messages);

    expect(visible).toHaveLength(10);
    expect(visible.map((message) => message.id)).toEqual([0, 1, 2, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('returns fewer than ten when the source has fewer standalone posts', () => {
    expect(getVisibleStocktwitsMessages([
      { id: 1, body: '$AAPL' },
      { id: 2, in_reply_to: 1 },
      { id: 3, body: 'Bullish $AAPL $MSFT' },
      { id: 4, body: 'Bearish $AAPL', sentiment: { basic: 'Bearish' } }
    ])).toHaveLength(2);
  });
});

describe('getClosestDatedMarketEvents', () => {
  const now = Date.parse('2026-11-07T12:00:00.000Z');

  it('shows nearby recent and upcoming events instead of the oldest rows first', () => {
    const events = [
      { date: '2026-05-01', id: 'oldest' },
      { date: '2026-10-31', id: 'recent' },
      { date: '2026-11-10', id: 'soon' },
      { date: '2027-05-01', id: 'far' },
      { date: '2026-11-20', id: 'later' },
      { date: '2026-11-06', id: 'yesterday' }
    ];
    expect(getClosestDatedMarketEvents(events, event => event.date, now).map(event => event.id))
      .toEqual(['recent', 'yesterday', 'soon', 'later', 'far'].sort((a, b) => {
        const dates: Record<string, string> = {
          recent: '2026-10-31', yesterday: '2026-11-06', soon: '2026-11-10',
          later: '2026-11-20', far: '2027-05-01'
        };
        return dates[a].localeCompare(dates[b]);
      }));
  });

  it('ignores invalid event dates and respects a bounded result count', () => {
    const events = [
      { date: 'invalid', id: 'invalid' },
      { date: '2026-11-08', id: 'tomorrow' },
      { date: '2026-11-09', id: 'next' }
    ];
    expect(getClosestDatedMarketEvents(events, event => event.date, now, 1).map(event => event.id))
      .toEqual(['tomorrow']);
    expect(getClosestDatedMarketEvents(events, event => event.date, now, 0)).toEqual([]);
  });
});

describe('Market Insights last-known-good recovery', () => {
  it('retains same-ticker earnings events and daily history when refresh requests fail', () => {
    const source = readMarketInsightsSource();
    expect(source.match(/data: current\.ticker === ticker \? current\.data : null/g)).toHaveLength(4);
    expect(source).toContain("translateText('Refresh failed; showing previously loaded events.', getAppLanguage())");
    expect(source).toContain("translateText('Refresh failed; showing previously loaded daily history.', getAppLanguage())");
    expect(source).toContain('currentEventsError && currentEvents');
    expect(source).toContain('historyError && currentHistory');
  });

  it('keeps event receipt time separate from unavailable provider observation time', () => {
    const source = readMarketInsightsSource();
    expect(source).toContain("marketEventLabel('Received')");
    expect(source).toContain("marketEventLabel('Observed time unavailable')");
  });
});

describe('earnings and daily history request wiring', () => {
  it('uses a bounded market-event date range and a source-aware daily history fallback', () => {
    const source = readMarketInsightsSource();
    expect(source).toContain('createMarketEventDateRange(new Date())');
    expect(source).toContain('applicationRuntime.marketData.loadMarketHistory({');
    expect(source).toContain('resolveMarketHistoryInceptionAt(position?.tranches, position?.startDate, state.startDate)');
    expect(source).not.toContain('marketHistoryProviderRegistry.fetchDailyHistory({');
    expect(source).toContain("marketEventLabel(currentHistory ? 'Refresh history' : 'Load daily history')");
    expect(source).toContain('{currentHistory.provider || \'Provider\'}');
    expect(source).toContain('getNextUpcomingEarningsDate(');
    expect(source).not.toContain('Load Finnhub history');
    expect(source).not.toContain('FINNHUB · {marketEventLabel(\'Received\')}');
    expect(source).toContain('portfolioStore.applyCorporateActionSplit(event)');
    expect(source).toContain('window.confirm(marketEventLabel(');
    expect(source).toContain("marketEventLabel('Corporate actions')");
    expect(source).toContain("marketEventLabel('Dividend events are evidence only; cash is recorded when broker settlement is confirmed.')");
    expect(source).toContain('applyMarketHistoryCorrectionsToResult(currentHistorySource, historySymbol, \'1D\', marketHistoryCorrections)');
    expect(source).toContain('portfolioStore.recordMarketHistoryCorrection(event)');
    expect(source).toContain('createMarketHistoryCorrectionEvent({');
    expect(source).toContain("marketEventLabel('Manual corrections affect this history list only; saved portfolio valuations and P&L are not rewritten.')");
  });
});


describe('getSafeNewsArticleUrl', () => {
  it('keeps absolute HTTP and HTTPS article links', () => {
    expect(getSafeNewsArticleUrl('https://example.com/article?id=1')).toBe('https://example.com/article?id=1');
    expect(getSafeNewsArticleUrl('http://example.com/story')).toBe('http://example.com/story');
  });

  it('rejects script, data, file, and other non-web schemes', () => {
    for (const value of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/article',
      '//example.com/article',
      '/relative/article'
    ]) {
      expect(getSafeNewsArticleUrl(value)).toBeNull();
    }
  });

  it('rejects malformed, credential-bearing, missing, and oversized URLs', () => {
    expect(getSafeNewsArticleUrl('not a url')).toBeNull();
    expect(getSafeNewsArticleUrl('https://user:pass@example.com/article')).toBeNull();
    expect(getSafeNewsArticleUrl('')).toBeNull();
    expect(getSafeNewsArticleUrl(null)).toBeNull();
    expect(getSafeNewsArticleUrl('https://example.com/' + 'x'.repeat(2_050))).toBeNull();
  });
});


describe('Market Insights display view models', () => {
  const data: YahooDeepStockData = {
    price: {
      current: null, previousClose: null, change: null, changePercent: null,
      preMarketPrice: null, preMarketChange: null, preMarketChangePercent: null,
      postMarketPrice: null, postMarketChange: null, postMarketChangePercent: null,
      regularMarketTime: null, preMarketTime: null, postMarketTime: null, marketState: null
    },
    valuation: { peTrailing: 0, peForward: 12.345, pegRatio: 0, shortPercentOfFloat: null, priceToBook: 2.5 },
    financialHealth: { profitMargin: 0, returnOnEquity: null, totalDebt: 2_500_000_000 },
    analystTargets: { mean: 12.345, high: null, low: 0, median: null, numberOfAnalysts: null, consensusRecommendation: '' },
    calendar: { earningsDate: null },
    upgradesDowngrades: [
      { firm: 'Alpha', fromGrade: 'Hold', toGrade: 'Buy', action: 'up' },
      { firm: 'Beta', fromGrade: 'Buy', toGrade: 'Buy', action: 'main' }
    ],
    earningsHistory: [],
    profile: {}
  };

  it('preserves fundamentals formatting and zero/missing display semantics', () => {
    expect(createMarketInsightsFundamentalsViewModel(data)).toEqual({
      trailingPe: '—',
      forwardPe: '12.35',
      pegRatio: 0,
      shortPercentOfFloat: '—',
      profitMargin: 0,
      returnOnEquity: '—',
      priceToBook: 2.5,
      totalDebt: '$2.50B'
    });
  });

  it('prepares the same analyst targets, recommendation and recent grade transitions', () => {
    expect(createMarketInsightsAnalystsViewModel(data)).toEqual({
      mean: '12.35',
      high: '—',
      low: '—',
      consensus: '—',
      recentActions: [
        { firm: 'Alpha', grade: 'Hold ➝ Buy', action: 'up' },
        { firm: 'Beta', grade: 'Buy', action: 'main' }
      ]
    });
  });
});

describe('mobile Market Insights navigation and feed ergonomics', () => {
  it('scrolls the selected tab into the tab rail without scrolling the page', () => {
    const source = readMarketInsightsSource();
    expect(source).toContain('const tabListRef = useRef<HTMLDivElement | null>(null)');
    expect(source).toContain('const tabBounds = activeTab.getBoundingClientRect()');
    expect(source).toContain("tabList.scrollTo({ left: nextScrollLeft, behavior: reducedMotion ? 'auto' : 'smooth' })");
    expect(source).toContain('ref={tabListRef}');
  });

  it('keeps the company and community feeds in the primary page scroll and supports expandable summaries', () => {
    const source = readMarketInsightsSource();
    expect(source).toContain("translateText(expanded ? 'Show less' : 'Show more', getAppLanguage())");
    expect(source).toContain('aria-expanded={expanded}');
    expect(source).not.toContain('h-[240px] overflow-y-auto');
    expect(source).not.toContain('h-[306px] overflow-y-auto');
    expect(source).toContain('Community posts are user discussion, not verified market evidence.');
    expect(source).toContain("translateText('Published', getAppLanguage())");
  });
});
