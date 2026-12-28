import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';


import { memo } from 'preact/compat';
import { useState, useEffect, useRef } from 'preact/hooks';
import { fetchMarketNews, fetchStocktwitsStream, fetchYahooDeepStockData, type MarketNewsFeed, type MarketNewsItem, type StocktwitsStream, type YahooDeepStockData } from '../services/api';
import { normalizeYahooDeepStockData } from '../services/yahooDeepDataContracts';
import { portfolioStore, usePortfolioSelector } from '../store/portfolioStore';
import { getMarketInsightsTicker, resolvePositionEntryDate } from '../domain/portfolioSelectors';
import { useApplicationRuntime } from '../ui/ApplicationRuntimeContext';
import type { BoardState } from '../types/portfolio';
import { getMarketInsightsRequestPlan, type MarketInsightsSection } from '../features/quotes/marketInsightsRequestPolicy';
import { fetchFinnhubMarketEvents } from '../services/finnhubMarketData';
import { normalizeInstrumentIdentity } from '../services/marketDataContracts';
import { createMarketEventDateRange, getNextUpcomingEarningsDate, type MarketEventsResult } from '../services/marketEvents';
import type { MarketHistoryResult, MarketPricePoint } from '../services/marketDataContracts';
import {
  applyMarketHistoryCorrectionsToResult,
  createMarketHistoryCorrectionEvent
} from '../services/marketHistoryCorrections';
import { getAppLanguage, translateText } from '../services/i18n';
import { getClosestDatedMarketEvents, getSafeNewsArticleUrl, getVisibleStocktwitsMessages } from '../features/quotes/marketInsightsContent';
import { marketEventLabel } from '../features/quotes/marketEventPresentation';

import { MarketNewsArticleDialog } from './MarketNewsArticleDialog';




import { MarketInsightsLoadingSkeleton } from './MarketInsightsLoadingSkeleton';
import { MarketInsightsNewsSection } from './MarketInsightsNewsSection';
import { MarketInsightsFundamentalsSection } from './MarketInsightsFundamentalsSection';
import { MarketInsightsAnalystsSection } from './MarketInsightsAnalystsSection';
import { MarketInsightsCalendarSection } from './MarketInsightsCalendarSection';
import { MarketInsightsSentimentSection } from './MarketInsightsSentimentSection';
import {
  createMarketInsightsFundamentalsViewModel,
  createMarketInsightsAnalystsViewModel
} from './marketInsightsPresentation';



type InsightSection = MarketInsightsSection;

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError');
}

const selectMarketInsightsTicker = (state: BoardState): string => getMarketInsightsTicker(state);
const selectMarketInsightsTickerOptions = (state: BoardState): string =>
  Object.keys(state.positions || {}).join('\u001f');

const INSIGHT_TABS: Array<{ id: InsightSection; domId: string; label: string }> = [
  { id: 'news', domId: 'insightTabNews', label: 'News' },
  { id: 'fundamentals', domId: 'insightTabFundamentals', label: 'Fundamentals' },
  { id: 'earnings', domId: 'insightTabEarnings', label: 'Earnings' },
  { id: 'analysts', domId: 'insightTabAnalysts', label: 'Analysts' }
];

function MarketInsightsPanelView() {
  const applicationRuntime = useApplicationRuntime();
  const ticker = usePortfolioSelector(selectMarketInsightsTicker);
  const historyInceptionDate = usePortfolioSelector(state => {
    const position = state.positions?.[ticker];
    return resolvePositionEntryDate(position?.tranches, position?.startDate || state.startDate);
  });
  const activeView = usePortfolioSelector(state => state.activeView);
  const tickerOptionsKey = usePortfolioSelector(selectMarketInsightsTickerOptions);
  const tickerOptions = tickerOptionsKey ? tickerOptionsKey.split('\u001f') : [];
  const isCombinedView = activeView === 'COMBINED';
  const corporateActionHistory = usePortfolioSelector(state => state.corporateActionEvents || []);
  const marketHistoryCorrections = usePortfolioSelector(state => state.marketHistoryCorrections || []);
  const [historyCorrectionDraft, setHistoryCorrectionDraft] = useState<{
    timestamp: number;
    previous: MarketPricePoint;
    correctedPrice: string;
    reason: string;
  } | null>(null);
  const [historyCorrectionFeedback, setHistoryCorrectionFeedback] = useState<{
    timestamp: number;
    message: string;
  } | null>(null);
  const [corporateActionFeedback, setCorporateActionFeedback] = useState<{
    sourceId: string; message: string;
  } | null>(null);
  const [activeSection, setActiveSection] = useState<InsightSection>('news');
  const [deepDataRequest, setDeepDataRequest] = useState<{
    ticker: string;
    loading: boolean;
    error: string | null;
  }>({ ticker, loading: false, error: null });
  const [deepDataRefreshRequest, setDeepDataRefreshRequest] = useState(0);
  const [stockData, setStockData] = useState<YahooDeepStockData | null>(null);
  const [stockDataTicker, setStockDataTicker] = useState<string | null>(null);
  const [newsData, setNewsData] = useState<MarketNewsFeed>([]);
  const [newsDisplayLimit, setNewsDisplayLimit] = useState(3);
  const [selectedNews, setSelectedNews] = useState<{ ticker: string; article: MarketNewsItem } | null>(null);
  const currentSelectedNews = selectedNews?.ticker === ticker ? selectedNews.article : null;
  const [newsLoading, setNewsLoading] = useState(false);
  const [newsError, setNewsError] = useState<string | null>(null);
  const [newsUpdatedAt, setNewsUpdatedAt] = useState<number | null>(null);
  const [newsRefreshRequest, setNewsRefreshRequest] = useState(0);
  const newsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const dismissNewsDialog = () => setSelectedNews(null);
  useEffect(() => {
    if (selectedNews && selectedNews.ticker !== ticker) setSelectedNews(null);
  }, [ticker, selectedNews]);
  const [marketEventsState, setMarketEventsState] = useState<{
    ticker: string | null; data: MarketEventsResult | null; loading: boolean; error: string | null;
  }>({ ticker: null, data: null, loading: false, error: null });
  const [marketEventsRefreshRequest, setMarketEventsRefreshRequest] = useState(0);
  const [marketHistoryState, setMarketHistoryState] = useState<{
    ticker: string | null; data: MarketHistoryResult | null; loading: boolean; error: string | null;
  }>({ ticker: null, data: null, loading: false, error: null });
  const [marketHistoryRequest, setMarketHistoryRequest] = useState(0);
  const marketEventsRequestIdRef = useRef(0);
  const marketHistoryRequestIdRef = useRef(0);
  const [stocktwitsData, setStocktwitsData] = useState<StocktwitsStream | null>(null);
  const [stocktwitsRequested, setStocktwitsRequested] = useState(false);
  const [stocktwitsLoading, setStocktwitsLoading] = useState(false);
  const [stocktwitsError, setStocktwitsError] = useState<string | null>(null);
  const [stocktwitsUpdatedAt, setStocktwitsUpdatedAt] = useState<number | null>(null);
  const [stocktwitsRefreshRequest, setStocktwitsRefreshRequest] = useState(0);
  const stocktwitsRequestIdRef = useRef(0);
  const newsRequestIdRef = useRef(0);
  const requestIdRef = useRef(0);
  const lastDeepDataManualRefreshRef = useRef(0);
  const lastNewsManualRefreshRef = useRef(0);
  const lastStocktwitsManualRefreshRef = useRef(0);
  const newsTickerRef = useRef<string | null>(null);
  const stocktwitsTickerRef = useRef<string | null>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const requestPlan = getMarketInsightsRequestPlan(ticker, activeSection, stocktwitsRequested);
  const currentStockData = stockDataTicker === ticker ? stockData : null;
  // Keep the last successful snapshot visible during a manual refresh. A first
  // load still gets a blocking loading state, scoped to the selected ticker.
  const loading = requestPlan.deepData && !currentStockData &&
    (deepDataRequest.ticker !== ticker || deepDataRequest.loading || !deepDataRequest.error);
  const error = requestPlan.deepData && deepDataRequest.ticker === ticker ? deepDataRequest.error : null;
  const hasCurrentNews = newsTickerRef.current === ticker;
  const currentNewsData = hasCurrentNews ? newsData : [];
  const currentNewsError = hasCurrentNews ? newsError : null;
  const currentNewsLoading = requestPlan.news && (!hasCurrentNews || newsLoading);
  const currentNewsUpdatedAt = hasCurrentNews ? newsUpdatedAt : null;
  const hasCurrentStocktwits = stocktwitsTickerRef.current === ticker;
  const currentStocktwitsData = hasCurrentStocktwits ? stocktwitsData : null;
  const currentStocktwitsError = hasCurrentStocktwits ? stocktwitsError : null;
  const currentStocktwitsLoading = requestPlan.stocktwits &&
    (!hasCurrentStocktwits || stocktwitsLoading);
  const currentStocktwitsUpdatedAt = hasCurrentStocktwits ? stocktwitsUpdatedAt : null;

  // Keep the detailed fundamentals/earnings/analyst request separate from news.
  // Background refreshes must not replace the current panel with a loading screen.
  useEffect(() => {
    if (!requestPlan.deepData) {
      setDeepDataRequest({ ticker, loading: false, error: null });
      return;
    }

    const forceOnStart = deepDataRefreshRequest !== lastDeepDataManualRefreshRef.current;
    lastDeepDataManualRefreshRef.current = deepDataRefreshRequest;
    const currentRequestId = ++requestIdRef.current;
    const controller = new AbortController();
    setDeepDataRequest({ ticker, loading: true, error: null });

    fetchYahooDeepStockData(ticker, forceOnStart, controller.signal)
      .then((data) => {
        if (currentRequestId !== requestIdRef.current) return;
        setStockData(data);
        setStockDataTicker(ticker);
        setDeepDataRequest({ ticker, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (currentRequestId !== requestIdRef.current) return;
        setDeepDataRequest({
          ticker,
          loading: false,
          error: isAbortError(err) ? null : err instanceof Error ? err.message : 'Unknown error'
        });
      });

    return () => {
      controller.abort();
      requestIdRef.current += 1;
    };
  }, [ticker, deepDataRefreshRequest, requestPlan.deepData]);

  // Company news loads on open and refreshes only when requested.
  useEffect(() => {
    if (!requestPlan.news) return;

    const forceOnStart = newsRefreshRequest !== lastNewsManualRefreshRef.current;
    lastNewsManualRefreshRef.current = newsRefreshRequest;
    if (newsTickerRef.current !== ticker) {
      newsTickerRef.current = ticker;
      setNewsData([]);
      setNewsUpdatedAt(null);
      setNewsError(null);
    }
    let disposed = false;
    const controller = new AbortController();

    const refreshNews = async (force: boolean) => {
      const currentRequestId = ++newsRequestIdRef.current;
      setNewsLoading(true);
      try {
        const news = await fetchMarketNews(ticker, force, controller.signal);
        if (disposed || currentRequestId !== newsRequestIdRef.current) return;
        setNewsData(Array.isArray(news) ? news : []);
        setNewsUpdatedAt(news.cacheMetadata?.fetchedAt ?? Date.now());
        setNewsError(null);
      } catch (err: unknown) {
        if (disposed || currentRequestId !== newsRequestIdRef.current || isAbortError(err)) return;
        setNewsError(translateText('Unable to load company news.', getAppLanguage()));
      } finally {
        if (!disposed && currentRequestId === newsRequestIdRef.current) setNewsLoading(false);
      }
    };

    void refreshNews(forceOnStart);
    return () => {
      disposed = true;
      controller.abort();
      newsRequestIdRef.current += 1;
    };
  }, [ticker, activeSection, newsRefreshRequest, requestPlan.news]);

  // Stocktwits is an optional secondary feed; defer its request until the user asks for it.
  useEffect(() => {
    if (!requestPlan.stocktwits) return;

    const forceOnStart = stocktwitsRefreshRequest !== lastStocktwitsManualRefreshRef.current;
    lastStocktwitsManualRefreshRef.current = stocktwitsRefreshRequest;
    if (stocktwitsTickerRef.current !== ticker) {
      stocktwitsTickerRef.current = ticker;
      setStocktwitsData(null);
      setStocktwitsUpdatedAt(null);
      setStocktwitsError(null);
    }
    let disposed = false;
    const controller = new AbortController();

    const refreshStocktwits = async (force: boolean) => {
      const currentRequestId = ++stocktwitsRequestIdRef.current;
      setStocktwitsLoading(true);
      try {
        const data = await fetchStocktwitsStream(ticker, force, controller.signal);
        if (disposed || currentRequestId !== stocktwitsRequestIdRef.current) return;
        setStocktwitsData(data);
        setStocktwitsUpdatedAt(data.cacheMetadata?.fetchedAt ?? Date.now());
        setStocktwitsError(null);
      } catch (err: unknown) {
        if (disposed || currentRequestId !== stocktwitsRequestIdRef.current || isAbortError(err)) return;
        setStocktwitsError(err instanceof Error ? err.message : 'Unable to load Stocktwits.');
      } finally {
        if (!disposed && currentRequestId === stocktwitsRequestIdRef.current) setStocktwitsLoading(false);
      }
    };

    void refreshStocktwits(forceOnStart);
    return () => {
      disposed = true;
      controller.abort();
      stocktwitsRequestIdRef.current += 1;
    };
  }, [ticker, stocktwitsRefreshRequest, stocktwitsRequested, requestPlan.stocktwits]);

  // Earnings/dividend events are fetched only when the Earnings tab is opened.
  // The Worker supplies server receipt time; provider observation/publication time
  // remains unknown unless a provider explicitly returns it.
  useEffect(() => {
    if (activeSection !== 'earnings' || !ticker) return;
    const requestId = ++marketEventsRequestIdRef.current;
    const controller = new AbortController();
    const { from, to } = createMarketEventDateRange(new Date());
    const symbol = ticker.trim().toUpperCase().replace(/\.US$/i, '');
    setMarketEventsState(current => ({
      ticker,
      data: current.ticker === ticker ? current.data : null,
      loading: true,
      error: null
    }));

    void fetchFinnhubMarketEvents(symbol, from, to, { signal: controller.signal })
      .then(data => {
        if (requestId !== marketEventsRequestIdRef.current) return;
        setMarketEventsState({ ticker, data, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (requestId !== marketEventsRequestIdRef.current || isAbortError(error)) return;
        setMarketEventsState(current => ({
          ticker,
          data: current.ticker === ticker ? current.data : null,
          loading: false,
          error: error instanceof Error ? error.message : 'Events unavailable'
        }));
      });

    return () => {
      controller.abort();
      marketEventsRequestIdRef.current += 1;
    };
  }, [ticker, activeSection, marketEventsRefreshRequest]);

  // Historical candles are opt-in rather than added to every earnings-tab load.
  // No exchange or currency is guessed from a bare ticker; the shared normalizer
  // marks provenance partial when the instrument mapping is incomplete.
  useEffect(() => {
    if (!marketHistoryRequest || activeSection !== 'earnings' || !ticker) return;
    const requestId = ++marketHistoryRequestIdRef.current;
    const controller = new AbortController();
    const symbol = ticker.trim().toUpperCase().replace(/\.US$/i, '');
    const identity = normalizeInstrumentIdentity({ symbol, assetType: 'EQUITY' }).instrument;
    if (!identity) {
      setMarketHistoryState({ ticker, data: null, loading: false, error: 'Daily history unavailable' });
      return;
    }
    const endAt = Date.now();
    const inceptionAt = historyInceptionDate
      ? Date.parse(historyInceptionDate + 'T00:00:00.000Z')
      : Number.NaN;
    const startAt = Number.isFinite(inceptionAt) && inceptionAt > 0
      ? Math.min(inceptionAt, endAt - 24 * 60 * 60 * 1000)
      : endAt - 90 * 24 * 60 * 60 * 1000;
    setMarketHistoryState(current => ({
      ticker,
      data: current.ticker === ticker ? current.data : null,
      loading: true,
      error: null
    }));
    void applicationRuntime.marketData.loadMarketHistory({
      instrument: identity,
      startAt,
      endAt,
      interval: '1D',
      signal: controller.signal
    }).then(data => {
      if (requestId !== marketHistoryRequestIdRef.current) return;
      setMarketHistoryState({ ticker, data, loading: false, error: null });
    }).catch((error: unknown) => {
      if (requestId !== marketHistoryRequestIdRef.current || isAbortError(error)) return;
      setMarketHistoryState(current => ({
        ticker,
        data: current.ticker === ticker ? current.data : null,
        loading: false,
        error: error instanceof Error ? error.message : 'Daily history unavailable'
      }));
    });
    return () => {
      controller.abort();
      marketHistoryRequestIdRef.current += 1;
    };
  }, [ticker, activeSection, marketHistoryRequest, historyInceptionDate, applicationRuntime]);

  useEffect(() => {
    const tabList = tabListRef.current;
    const activeTab = tabRefs.current[activeSection];
    if (!tabList || !activeTab) return;

    const listBounds = tabList.getBoundingClientRect();
    const tabBounds = activeTab.getBoundingClientRect();
    const tabLeft = tabBounds.left - listBounds.left + tabList.scrollLeft;
    const tabRight = tabLeft + tabBounds.width;
    let nextScrollLeft = tabList.scrollLeft;

    if (tabLeft < tabList.scrollLeft) nextScrollLeft = Math.max(0, tabLeft - 8);
    else if (tabRight > tabList.scrollLeft + tabList.clientWidth) {
      nextScrollLeft = tabRight - tabList.clientWidth + 8;
    }

    if (nextScrollLeft === tabList.scrollLeft) return;
    const reducedMotion = typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (typeof tabList.scrollTo === 'function') {
      tabList.scrollTo({ left: nextScrollLeft, behavior: reducedMotion ? 'auto' : 'smooth' });
    } else {
      tabList.scrollLeft = nextScrollLeft;
    }
  }, [activeSection]);

  const handleTabKeyDown = (event: KeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const currentIndex = INSIGHT_TABS.findIndex((t) => t.id === activeSection);
    if (currentIndex < 0) return;

    event.preventDefault();
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? INSIGHT_TABS.length - 1
          : (currentIndex + (event.key === 'ArrowRight' ? 1 : INSIGHT_TABS.length - 1)) %
          INSIGHT_TABS.length;

    const nextTab = INSIGHT_TABS[nextIndex];
    tabRefs.current[nextTab.id]?.focus();
    setActiveSection(nextTab.id);
  };

  // Keep terse and multi-cashtag standalone posts, but exclude bearish entries.
  // Apply the ten-post limit after those two content filters.
  const filteredStocktwitsMessages = getVisibleStocktwitsMessages(currentStocktwitsData?.messages ?? [], 10);
  const safeStocktwitsStreamUrl = getSafeNewsArticleUrl(currentStocktwitsData?.streamUrl);
  const stocktwitsExternalLink = (
    <>
      {safeStocktwitsStreamUrl && (
        <a href={safeStocktwitsStreamUrl} target="_blank" rel="noopener noreferrer"
          class="inline-flex min-h-11 items-center text-[10px] font-semibold text-cyan-400 hover:text-cyan-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
          Open Stocktwits ↗
        </a>
      )}
    </>
  );


  const renderContent = () => {
    if (!ticker) {
      return (
        <div class="py-4 text-center text-xs text-slate-500">
          Select a margin position to load its market insights.
        </div>
      );
    }

    if (loading) {
      return (
        <MarketInsightsLoadingSkeleton label="Loading live data..." />
      );
    }

    if (error && !currentStockData) {
      return (
        <div role="alert" class="flex flex-col items-start gap-2 py-3 text-xs text-rose-400">
          <span>Failed to load insights: {error}</span>
          <button
            type="button"
            onClick={() => setDeepDataRefreshRequest((value) => value + 1)}
            class="min-h-11 rounded border border-rose-800/70 px-2.5 py-1.5 font-semibold text-rose-200 transition hover:bg-rose-950/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-rose-400"
            aria-label="Retry market data refresh"
          >
            Retry
          </button>
        </div>
      );
    }

    if (activeSection === 'news') {
      return (
        <MarketInsightsNewsSection
          currentNewsData={currentNewsData}
          currentNewsLoading={currentNewsLoading}
          currentNewsError={currentNewsError}
          currentNewsUpdatedAt={currentNewsUpdatedAt}
          newsDisplayLimit={newsDisplayLimit}
          setNewsDisplayLimit={setNewsDisplayLimit}
          onSelectArticle={(n, event) => {
            newsTriggerRef.current = event.currentTarget;
            setSelectedNews({ ticker, article: n });
          }}
        />
      );
    }

    const data = currentStockData ?? normalizeYahooDeepStockData(null);

    if (activeSection === 'fundamentals') {
      return <MarketInsightsFundamentalsSection viewModel={createMarketInsightsFundamentalsViewModel(data)} />;
    }

    if (activeSection === 'analysts') {
      return <MarketInsightsAnalystsSection viewModel={createMarketInsightsAnalystsViewModel(data)} />;
    }

    if (activeSection === 'earnings') {
      const cal = data.calendar || {};
      const eh = data.earningsHistory || [];

      const currentEvents = marketEventsState.ticker === ticker ? marketEventsState.data : null;
      const eventsLoading = marketEventsState.ticker === ticker && marketEventsState.loading;
      const currentEventsError = marketEventsState.ticker === ticker ? marketEventsState.error : null;
      const currentHistorySource = marketHistoryState.ticker === ticker ? marketHistoryState.data : null;
      const historySymbol = currentHistorySource?.instrument?.symbol ??
        ticker.trim().toUpperCase().replace(/\.US$/i, '');
      const historyCorrectionApplication = currentHistorySource
        ? applyMarketHistoryCorrectionsToResult(currentHistorySource, historySymbol, '1D', marketHistoryCorrections)
        : null;
      const currentHistory = historyCorrectionApplication?.result ?? null;
      const historyLoading = marketHistoryState.ticker === ticker && marketHistoryState.loading;
      const historyError = marketHistoryState.ticker === ticker ? marketHistoryState.error : null;
      const upcomingEarnings = getClosestDatedMarketEvents(
        currentEvents?.earnings ?? [], event => event.eventDate
      );
      const upcomingDividends = getClosestDatedMarketEvents(
        currentEvents?.dividends ?? [], event => event.exDate
      );
      const corporateActions = currentEvents?.corporateActions ?? [];
      const recordedCorporateActionIds = new Set(corporateActionHistory.map(event => event.sourceId));
      const nextEarningsDate = getNextUpcomingEarningsDate(
        currentEvents?.earnings ?? [], Date.now()
      ) ?? getNextUpcomingEarningsDate(
        typeof cal.earningsDate === 'string' ? [{ eventDate: cal.earningsDate }] : [], Date.now()
      ) ?? 'TBD';
      const latestHistory = currentHistory?.points.slice(-5).reverse() ?? [];

      return (
        <MarketInsightsCalendarSection
          viewModel={{
            earningsHistory: eh,
            currentEvents,
            eventsLoading,
            currentEventsError,
            currentHistory,
            historySymbol,
            historyCorrectionApplication,
            historyLoading,
            historyError,
            upcomingEarnings,
            upcomingDividends,
            corporateActions,
            recordedCorporateActionIds,
            nextEarningsDate,
            latestHistory
          }}
          marketHistoryCorrections={marketHistoryCorrections}
          corporateActionHistory={corporateActionHistory}
          corporateActionFeedback={corporateActionFeedback}
          historyCorrectionDraft={historyCorrectionDraft}
          historyCorrectionFeedback={historyCorrectionFeedback}
          onRefreshEvents={() => setMarketEventsRefreshRequest(value => value + 1)}
          onRefreshHistory={() => setMarketHistoryRequest(value => value + 1)}
          onStartHistoryCorrection={(point) => {
            setHistoryCorrectionFeedback(null);
            setHistoryCorrectionDraft({
              timestamp: point.timestamp,
              previous: point,
              correctedPrice: String(point.price),
              reason: ''
            });
          }}
          onCorrectionPriceChange={(value) => setHistoryCorrectionDraft(current => current
            ? { ...current, correctedPrice: value }
            : current)}
          onCorrectionReasonChange={(value) => setHistoryCorrectionDraft(current => current
            ? { ...current, reason: value }
            : current)}
          onSaveHistoryCorrection={() => {
            const draft = historyCorrectionDraft;
            if (!draft) return;
            const recordedAt = Date.now();
            try {
              const event = createMarketHistoryCorrectionEvent({
                symbol: historySymbol,
                interval: '1D',
                timestamp: draft.timestamp,
                provider: 'USER',
                receivedAt: recordedAt,
                recordedAt,
                previous: draft.previous,
                corrected: {
                  ...draft.previous,
                  price: Number(draft.correctedPrice)
                },
                reason: draft.reason
              });
              const saved = portfolioStore.recordMarketHistoryCorrection(event);
              setHistoryCorrectionFeedback({
                timestamp: draft.timestamp,
                message: saved
                  ? marketEventLabel('Correction saved to history.')
                  : marketEventLabel('Could not save history correction.')
              });
              if (saved) setHistoryCorrectionDraft(null);
            } catch {
              setHistoryCorrectionFeedback({
                timestamp: draft.timestamp,
                message: marketEventLabel('Could not save history correction.')
              });
            }
          }}
          onCancelHistoryCorrection={() => setHistoryCorrectionDraft(null)}
          onCorporateActionAction={(event) => {
            const isDividend = event.kind === 'cash_dividend';
            if (isDividend) {
              const saved = portfolioStore.recordCorporateActionEvidence(event);
              setCorporateActionFeedback({
                sourceId: event.sourceId,
                message: saved
                  ? marketEventLabel('Dividend evidence saved')
                  : marketEventLabel('Could not save this corporate action.')
              });
              return;
            }
            const confirmed = window.confirm(marketEventLabel('Apply the verified share ratio to every eligible pre-action lot? Total acquisition cost will remain unchanged. No cash receipt or investment profit will be created.'));
            if (!confirmed) return;
            const saved = portfolioStore.applyCorporateActionSplit(event);
            const message = !saved
              ? marketEventLabel('Could not save this corporate action.')
              : saved.status === 'applied'
                ? marketEventLabel('Split applied; cost basis preserved.')
                : marketEventLabel('Split evidence saved for review. No position or cash was changed.');
            setCorporateActionFeedback({ sourceId: event.sourceId, message });
          }}
        />
      );

    }

    return null;
  };

  return (
    <>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="text-sm font-black uppercase tracking-wider text-slate-100">
              {translateText('Market insights', getAppLanguage())}{' '}
              <span id="marketInsightsTicker" class="text-cyan-300">
                {ticker ? `· ${ticker}` : ''}
              </span>
            </h2>
            {loading && (
              <span
                id="marketInsightsStatus"
                class="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[9px] font-semibold text-slate-400"
                role="status"
              >
                {translateText('Loading', getAppLanguage())}
              </span>
            )
            }
          </div>
        </div>
        {isCombinedView && tickerOptions.length > 1 && (
          <label class="market-insights-ticker-control">
            <span>{translateText('Research ticker', getAppLanguage())}</span>
            <select
              id="marketInsightsTickerSelect"
              aria-label={translateText('Select research ticker', getAppLanguage())}
              value={ticker}
              onChange={(event) => {
                const nextTicker = (event.currentTarget as HTMLSelectElement).value;
                if (tickerOptions.includes(nextTicker) && nextTicker !== ticker) {
                  portfolioStore.setDerivedState({ selectedTicker: nextTicker }, false);
                }
              }}
             {...nonAuthFieldProps}>
              {tickerOptions.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>
          </label>
        )}
        {isCombinedView && ticker && (
          <p class="market-insights-research-note">
            {translateText('Company research applies to the selected ticker; AI Portfolio Review remains portfolio-wide.', getAppLanguage())}
          </p>
        )}
        {requestPlan.deepData && (!error || !currentStockData) && (
          <button
            type="button"
            onClick={() => setDeepDataRefreshRequest((value) => value + 1)}
            disabled={deepDataRequest.ticker === ticker && deepDataRequest.loading}
            class="min-h-11 rounded border border-slate-700 px-2.5 py-1 text-[10px] font-semibold text-cyan-300 transition hover:border-cyan-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={translateText('Refresh market data', getAppLanguage())}
            aria-busy={deepDataRequest.ticker === ticker && deepDataRequest.loading}
          >
            {deepDataRequest.ticker === ticker && deepDataRequest.loading
              ? translateText('Refreshing…', getAppLanguage())
              : translateText(error ? 'Retry' : 'Refresh', getAppLanguage())}
          </button>
        )}
        {activeSection === 'news' && (
          <button type="button" onClick={() => setNewsRefreshRequest((value) => value + 1)} disabled={currentNewsLoading}
            class="min-h-11 rounded border border-slate-700 px-2.5 py-1 text-[10px] font-semibold text-cyan-300 hover:border-cyan-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={translateText('Refresh company news', getAppLanguage())} aria-busy={currentNewsLoading}>
            {currentNewsLoading ? translateText('Refreshing…', getAppLanguage()) : translateText(currentNewsError ? 'Retry' : 'Refresh', getAppLanguage())}
          </button>
        )}
      </div>

      <div
        id="marketInsightsTabs"
        ref={tabListRef}
        onKeyDown={handleTabKeyDown}
        class="flex gap-1 overflow-x-auto overscroll-x-contain border-b border-slate-800 pb-2"
        role="tablist"
        aria-label={translateText('Market insight categories', getAppLanguage())}
      >
        {INSIGHT_TABS.map((tab) => {
          const selected = activeSection === tab.id;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              type="button"
              id={tab.domId}
              data-insight={tab.id}
              onClick={() => setActiveSection(tab.id)}
              role="tab"
              aria-controls="marketInsightsContent"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              class={`insight-tab min-h-11 whitespace-nowrap rounded px-2.5 py-1.5 text-[10px] font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ${selected
                ? 'bg-cyan-400 text-slate-950 shadow-sm shadow-cyan-950'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'
                }`}
            >
              {translateText(tab.label, getAppLanguage())}
            </button>
          );
        })}
      </div>

      <div
        key={activeSection}
        id="marketInsightsContent"
        class="min-h-24 rounded-lg border border-slate-800/80 bg-slate-950/70 p-3 text-xs text-slate-300"
        role="tabpanel"
        aria-labelledby={
          INSIGHT_TABS.find((t) => t.id === activeSection)?.domId || 'insightTabNews'
        }
        aria-live="polite"
        aria-busy={loading}
      >
        {currentStockData?.cacheMetadata?.freshness === 'stale' && (
          <div role="status" class="mb-3 flex items-center justify-between gap-2 rounded border border-amber-900/60 bg-amber-950/20 px-2.5 py-2 text-[10px] text-amber-300">
            <span>{translateText('Stale', getAppLanguage())} · {translateText('Showing last-known-good market research.', getAppLanguage())}</span>
          </div>
        )}
        {error && currentStockData && (
          <div role="alert" class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded border border-amber-900/60 bg-amber-950/20 px-2.5 py-2 text-[10px] text-amber-300">
            <span>{translateText('Refresh failed; showing previously loaded market data.', getAppLanguage())} {error}</span>
            <button
              type="button"
              onClick={() => setDeepDataRefreshRequest((value) => value + 1)}
              class="min-h-11 rounded border border-amber-800/70 px-2.5 py-1 font-semibold text-amber-100 transition hover:bg-amber-900/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300"
              aria-label={translateText('Retry market data refresh', getAppLanguage())}
            >
              {translateText('Retry', getAppLanguage())}
            </button>
          </div>
        )}
        {renderContent()}
      </div>

      <MarketInsightsSentimentSection
        ticker={ticker}
        currentStocktwitsData={currentStocktwitsData}
        currentStocktwitsLoading={currentStocktwitsLoading}
        currentStocktwitsError={currentStocktwitsError}
        currentStocktwitsUpdatedAt={currentStocktwitsUpdatedAt}
        stocktwitsRequested={stocktwitsRequested}
        filteredStocktwitsMessages={filteredStocktwitsMessages}
        stocktwitsExternalLink={stocktwitsExternalLink}
        onRefresh={() => {
          if (stocktwitsRequested) setStocktwitsRefreshRequest((value) => value + 1);
          else setStocktwitsRequested(true);
        }}
      />

      <MarketNewsArticleDialog
        article={currentSelectedNews}
        restoreFocusRef={newsTriggerRef}
        onClose={dismissNewsDialog}
      />
    </>
  );
}

export const MarketInsightsPanel = memo(MarketInsightsPanelView);
