import { formatRelativeTime } from '../utils/relativeTime';
import { getAppLanguage, translateText } from '../services/i18n';
import { decodeHtmlEntities } from '../utils/formatters';
import { renderStocktwitsBody } from '../features/quotes/stocktwitsMessagePresentation';
import { getStocktwitsSentiment } from '../features/quotes/marketInsightsContent';
import type { StocktwitsMessage, StocktwitsStream } from '../services/api';
import type { ComponentChildren } from 'preact';
import { MarketInsightsLoadingSkeleton } from './MarketInsightsLoadingSkeleton';

interface MarketInsightsSentimentSectionProps {
  ticker: string;
  currentStocktwitsData: StocktwitsStream | null;
  currentStocktwitsLoading: boolean;
  currentStocktwitsError: string | null;
  currentStocktwitsUpdatedAt: number | null;
  stocktwitsRequested: boolean;
  filteredStocktwitsMessages: StocktwitsMessage[];
  stocktwitsExternalLink: ComponentChildren;
  onRefresh: () => void;
}
/** Optional Stocktwits community feed; requests remain parent-owned. */
export function MarketInsightsSentimentSection({
  ticker,
  currentStocktwitsData,
  currentStocktwitsLoading,
  currentStocktwitsError,
  currentStocktwitsUpdatedAt,
  stocktwitsRequested,
  filteredStocktwitsMessages,
  stocktwitsExternalLink,
  onRefresh
}: MarketInsightsSentimentSectionProps) {
  return (
      <section class="mt-3 rounded-lg border border-slate-800/80 bg-slate-950/70 p-3" aria-labelledby="stocktwitsHeading">
        <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="stocktwitsHeading" class="text-xs font-black uppercase tracking-wider text-slate-100">
              Stocktwits <span class="text-cyan-300">{ticker ? `· ${ticker}` : ''}</span>
            </h3>
            <p class="mt-1 text-[10px] text-slate-500">{translateText('Community posts are user discussion, not verified market evidence.', getAppLanguage())}</p>
          </div>
          <button type="button" onClick={onRefresh} disabled={currentStocktwitsLoading}
            class="min-h-11 rounded border border-slate-700 px-2.5 py-1 text-[10px] font-semibold text-cyan-300 hover:border-cyan-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={translateText('Refresh Stocktwits messages', getAppLanguage())} aria-busy={currentStocktwitsLoading}>
            {currentStocktwitsLoading ? translateText('Refreshing…', getAppLanguage()) : translateText(stocktwitsRequested ? currentStocktwitsError ? 'Retry' : 'Refresh' : 'Load', getAppLanguage())}
          </button>
          {stocktwitsExternalLink}
        </div>

        {!ticker ? (
          <p class="py-2 text-xs text-slate-500">{translateText('Select a ticker to view community posts.', getAppLanguage())}</p>
        ) : currentStocktwitsLoading && !currentStocktwitsData?.messages.length ? (
          <MarketInsightsLoadingSkeleton label={translateText('Loading Stocktwits stream…', getAppLanguage())} variant="community" />
        ) : currentStocktwitsError && !currentStocktwitsData?.messages.length ? (
          <p class="py-2 text-xs text-rose-400">{translateText('Stocktwits unavailable', getAppLanguage())}: {currentStocktwitsError}</p>
        ) : !stocktwitsRequested ? (
          <p class="py-2 text-xs text-slate-500">{translateText('Load Stocktwits messages to view community posts.', getAppLanguage())}</p>
        ) : !currentStocktwitsData?.messages.length ? (
          <p class="py-2 text-xs text-slate-500">{translateText('No recent Stocktwits messages found.', getAppLanguage())}</p>
        ) : (
          <div class="stocktwits-feed-enter space-y-2">
            <p class="text-[10px] text-slate-500">{currentStocktwitsUpdatedAt ? `${translateText('App received', getAppLanguage())} ${formatRelativeTime(currentStocktwitsUpdatedAt)}` : ''}{currentStocktwitsLoading ? ` · ${translateText('Refreshing…', getAppLanguage())}` : ''}</p>
            {currentStocktwitsError && <p class="text-[10px] text-amber-400">{translateText('Refresh failed; showing previously loaded messages.', getAppLanguage())}</p>}
            <div class="stocktwits-feed-list @container h-[306px] overflow-y-auto overscroll-contain pr-1" role="region" aria-label={translateText('Stocktwits messages', getAppLanguage())} tabIndex={0}>
              <div class="grid grid-cols-1 gap-2.5 @lg:grid-cols-2">
                {filteredStocktwitsMessages.length === 0 ? (
                <p class="col-span-full rounded border border-slate-800 bg-slate-900/40 p-3 text-xs text-slate-500">{translateText('No single-ticker messages found.', getAppLanguage())}</p>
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
