import { useState } from 'preact/hooks';
import { nonAuthFieldProps } from '../ui/nonAuthFieldProps';
import { formatRelativeTime } from '../utils/relativeTime';
import { getAppLanguage, translateText } from '../services/i18n';
import { formatNewsRelativeTime } from '../features/quotes/marketInsightsContent';
import type { MarketNewsItem } from '../services/api';
import type { TargetedMouseEvent } from 'preact';
import { MarketInsightsLoadingSkeleton } from './MarketInsightsLoadingSkeleton';

interface MarketInsightsNewsSectionProps {
  currentNewsData: MarketNewsItem[];
  currentNewsLoading: boolean;
  currentNewsError: string | null;
  currentNewsUpdatedAt: number | null;
  newsDisplayLimit: number;
  setNewsDisplayLimit: (limit: number) => void;
  onSelectArticle: (article: MarketNewsItem, event: TargetedMouseEvent<HTMLButtonElement>) => void;
}

/** Company news feed; loading, error, empty and populated markup is unchanged. */
export function MarketInsightsNewsSection({
  currentNewsData,
  currentNewsLoading,
  currentNewsError,
  currentNewsUpdatedAt,
  newsDisplayLimit,
  setNewsDisplayLimit,
  onSelectArticle
}: MarketInsightsNewsSectionProps) {
  const [expandedSummaryKeys, setExpandedSummaryKeys] = useState<Record<string, boolean>>({});
  return (() => {
if (currentNewsLoading && currentNewsData.length === 0) {
        return <MarketInsightsLoadingSkeleton label={translateText('Loading company news…', getAppLanguage())} variant="news" />;
      }
      if (currentNewsError && currentNewsData.length === 0) {
        return <div class="py-3 text-rose-400 text-xs">{translateText('Failed to load news', getAppLanguage())}: {currentNewsError}</div>;
      }
      if (!currentNewsData || currentNewsData.length === 0) {
        return <div class="py-3 text-slate-500 text-xs">{translateText('No recent news found.', getAppLanguage())}</div>;
      }
      return (
        <div class="news-feed-enter space-y-2 mt-2">
          {currentNewsError && <p class="text-[10px] text-amber-400">{translateText('Refresh failed; showing previously loaded news.', getAppLanguage())}</p>}
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-[10px] text-slate-500">{currentNewsUpdatedAt ? `${translateText('App received', getAppLanguage())} ${formatRelativeTime(Math.floor(currentNewsUpdatedAt / 1000) * 1000)}` : ''}{currentNewsLoading ? ` · ${translateText('Refreshing…', getAppLanguage())}` : ''}</p>
            <label class="inline-flex items-center gap-1.5 text-[10px] text-slate-400">
              <span>{translateText('News count', getAppLanguage())}</span>
              <select
                aria-label={translateText('News count', getAppLanguage())}
                value={newsDisplayLimit}
                onChange={event => {
                  const value = Number((event.currentTarget as HTMLSelectElement).value);
                  if (Number.isInteger(value) && value >= 3 && value <= 10) setNewsDisplayLimit(value);
                }}
                class="min-h-8 rounded border border-slate-700 bg-slate-900 px-2 text-[10px] text-slate-200"
               {...nonAuthFieldProps}>
                {Array.from({ length: 8 }, (_, index) => index + 3).map(value => (
                  <option key={value} value={value}>{value}</option>
                ))}
              </select>
            </label>
          </div>
          <div class="news-feed-list @container min-w-0" role="region" aria-label={translateText('Company news articles', getAppLanguage())} tabIndex={0}>
            <div class="grid grid-cols-1 gap-2.5 @lg:grid-cols-2">
              {currentNewsData.slice(0, newsDisplayLimit).map((n, idx) => (
              <article
                key={n.id || n.url || idx}
                class="news-feed-item min-w-0 rounded border border-slate-800 bg-slate-900/60 p-2 hover:border-cyan-800 transition"
              >
                <div class="mb-1 flex flex-wrap items-center gap-x-1 text-[10px] text-cyan-400">
                  <span>{translateText('Published', getAppLanguage())} {formatNewsRelativeTime(n.datetime)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{n.source || translateText('News', getAppLanguage())}</span>
                </div>
                <button
                  type="button"
                  onClick={(event) => onSelectArticle(n, event)}
                  aria-haspopup="dialog"
                  aria-label={`${translateText('Read news', getAppLanguage())}: ${n.headline || translateText('Untitled article', getAppLanguage())}`}
                  class="min-h-11 w-full text-left text-xs font-semibold leading-snug text-slate-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                >
                  {n.headline || translateText('Untitled article', getAppLanguage())}
                </button>
                {n.summary && (() => {
                  const summaryKey = String(n.id || n.url || idx);
                  const summaryId = `marketNewsSummary-${idx}`;
                  const expanded = Boolean(expandedSummaryKeys[summaryKey]);
                  return (
                    <>
                      <p id={summaryId} class={`mt-1 text-[11px] leading-relaxed text-slate-400 ${expanded ? '' : 'line-clamp-2'}`}>{n.summary}</p>
                      <button
                        type="button"
                        aria-expanded={expanded}
                        aria-controls={summaryId}
                        onClick={() => setExpandedSummaryKeys(current => ({ ...current, [summaryKey]: !current[summaryKey] }))}
                        class="inline-flex min-h-11 items-center text-left text-[10px] font-semibold text-cyan-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
                      >
                        {translateText(expanded ? 'Show less' : 'Show more', getAppLanguage())}
                      </button>
                    </>
                  );
                })()}
              </article>
              ))}
            </div>
          </div>
        </div>
      );
  })();
}
