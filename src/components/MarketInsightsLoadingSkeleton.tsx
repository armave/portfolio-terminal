import { getAppLanguage, translateText } from '../services/i18n';

type MarketInsightsLoadingSkeletonProps = {
  label: string;
  variant?: 'standard' | 'news' | 'community';
};

/** Reserve the feed's first-load footprint while its multi-card content is fetched. */
function MarketInsightsLoadingSkeleton({
  label,
  variant = 'standard'
}: MarketInsightsLoadingSkeletonProps) {
  const minHeightClass = variant === 'news'
    ? 'min-h-[296px]'
    : variant === 'community'
      ? 'min-h-[334px]'
      : 'min-h-[240px]';
  const loadingLabel = translateText(label, getAppLanguage());

  return (
    <div
      role="status"
      aria-busy="true"
      class={`grid grid-rows-3 gap-2 ${minHeightClass}`}
    >
      <span class="sr-only">{loadingLabel}</span>
      {Array.from({ length: 3 }, (_, index) => (
        <div
          key={index}
          class="rounded-lg border border-slate-800/80 bg-slate-900/60 p-3"
          aria-hidden="true"
        >
          <div class="flex items-center justify-between gap-3">
            <div class="h-2 w-20 animate-pulse motion-reduce:animate-none rounded bg-slate-700/70" />
            <div class="h-2 w-12 animate-pulse motion-reduce:animate-none rounded bg-slate-800" />
          </div>
          <div class="mt-3 h-3 w-full animate-pulse motion-reduce:animate-none rounded bg-slate-700/60" />
          <div class="mt-2 h-2 w-4/5 animate-pulse motion-reduce:animate-none rounded bg-slate-800" />
        </div>
      ))}
    </div>
  );
}
export { MarketInsightsLoadingSkeleton };
