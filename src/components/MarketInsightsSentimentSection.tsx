import { formatRelativeTime } from '../utils/relativeTime';
import { decodeHtmlEntities } from '../utils/formatters';
import { getAppLanguage, translateText } from '../services/i18n';
import { renderStocktwitsBody } from '../features/quotes/stocktwitsMessagePresentation';
import { getStocktwitsSentiment } from '../features/quotes/marketInsightsContent';
import type { StocktwitsMessage, StocktwitsStream } from '../services/api';
import { MarketInsightsLoadingSkeleton } from './MarketInsightsLoadingSkeleton';

interface MarketInsightsSentimentSectionProps {
  ticker: string;
  currentStocktwitsData: StocktwitsStream | null;
  currentStocktwitsLoading: boolean;
  currentStocktwitsError: string | null;
  currentStocktwitsUpdatedAt: number | null;
  stocktwitsRequested: boolean;
  filteredStocktwitsMessages: StocktwitsMessage[];
  safeStocktwitsStreamUrl: string | null;
  onRefresh: () => void;
}

/** Optional Stocktwits community feed with request/cache ownership in Market Insights. */
export function MarketInsightsSentimentSection({
  ticker,
  currentStocktwitsData,
  currentStocktwitsLoading,
  currentStocktwitsError,
  currentStocktwitsUpdatedAt,
  stocktwitsRequested,
  filteredStocktwitsMessages,
  safeStocktwitsStreamUrl,
  onRefresh
}: MarketInsightsSentimentSectionProps) {
  return (
<section class="mt-3 rounded-lg border border-slate-800/80 bg-slate-950/70 p-3" aria-labelledby="stocktwitsHeading">
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="stocktwitsHeading" class="text-xs font-black uppercase tracking-wider text-slate-100">
              Stocktwits <span class="text-cyan-300">{ticker ? `· ${ticker}` : ''}</span>
            </h3>
          </div>
          <button type="button" onClick={onRefresh}
            class="min-h-11 rounded border border-slate-700 px-2.5 py-1 text-[10px] font-semibold text-cyan-300 hover:border-cyan-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
            aria-label="Refresh Stocktwits messages">
            {currentStocktwitsLoading ? 'Refreshing…' : stocktwitsRequested ? 'Refresh' : 'Load'}
          </button>
          {safeStocktwitsStreamUrl && (
            <a href={safeStocktwitsStreamUrl} target="_blank" rel="noopener noreferrer"
              class="inline-flex min-h-11 items-center text-[10px] font-semibold text-cyan-400 hover:text-cyan-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">
              Open Stocktwits ↗
            </a>
          )}
        </div>

        {!ticker ? (
          <p class="py-2 text-xs text-slate-500">Select a ticker to view community posts.</p>
        ) : currentStocktwitsLoading && !currentStocktwitsData?.messages.length ? (
          <MarketInsightsLoadingSkeleton label="Loading Stocktwits stream…" variant="community" />
        ) : currentStocktwitsError && !currentStocktwitsData?.messages.length ? (
          <p class="py-2 text-xs text-rose-400">Stocktwits unavailable: {currentStocktwitsError}</p>
        ) : !stocktwitsRequested ? (
          <p class="py-2 text-xs text-slate-500">Load Stocktwits messages to view community posts.</p>
        ) : !currentStocktwitsData?.messages.length ? (
          <p class="py-2 text-xs text-slate-500">No recent Stocktwits messages found.</p>
        ) : (
          <div class="stocktwits-feed-enter space-y-2">
            <p class="text-[10px] text-slate-500">{currentStocktwitsUpdatedAt ? `Updated ${formatRelativeTime(currentStocktwitsUpdatedAt)}` : ''}{currentStocktwitsLoading ? ' · Refreshing…' : ''}</p>
            {currentStocktwitsError && <p class="text-[10px] text-amber-400">Refresh failed; showing previously loaded messages.</p>}
            <div class="stocktwits-feed-list @container h-[306px] overflow-y-auto overscroll-contain pr-1" role="region" aria-label="Stocktwits messages" tabIndex={0}>
              <div class="grid grid-cols-1 gap-2.5 @lg:grid-cols-2">
                {filteredStocktwitsMessages.length === 0 ? (
                <p class="col-span-full rounded border border-slate-800 bg-slate-900/40 p-3 text-xs text-slate-500">No single-ticker messages found.</p>
              ) : filteredStocktwitsMessages.map((message, idx) => {
                const sentiment = getStocktwitsSentiment(message);
                const sentimentClass = sentiment?.toLowerCase() === 'bullish'
                  ? 'text-emerald-400 border-emerald-900/70'
                  : sentiment?.toLowerCase() === 'bearish'
                    ? 'text-rose-400 border-rose-900/70'
                    : 'text-slate-400 border-slate-700';
                const createdAt = Date.parse(message.created_at ?? '');
                return (
                  <article key={message.id || idx} class="stocktwits-feed-item rounded border border-slate-800 bg-slate-900/50 p-2.5">
                    <div class="mb-1 flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                      <span class="font-semibold text-slate-300">@{message.user?.username || message.user?.name || 'user'}</span>
                      {Number.isFinite(createdAt) && <span>{formatRelativeTime(createdAt)}</span>}
                      {sentiment && <span class={`rounded border px-1.5 py-0.5 font-bold uppercase ${sentimentClass}`}>{sentiment}</span>}
                      {typeof message.likes?.total === 'number' && <span class="text-rose-400">♥ {message.likes.total}</span>}
                    </div>
                    <p class="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-200">{renderStocktwitsBody(decodeHtmlEntities(typeof message.body === 'string' ? message.body : ''))}</p>
                  </article>
                );
              })}
              </div>
            </div>
          </div>
        )}
      </section>
  );
}
