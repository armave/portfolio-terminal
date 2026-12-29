import type { ComponentChildren } from 'preact';
import { useRef } from 'preact/hooks';
import { useSharedUiClock } from '../ui/useSharedUiClock';
import { formatRelativeTime } from '../utils/relativeTime';
import { getSafeNewsArticleUrl } from '../features/quotes/marketInsightsContent';
import { getAppLanguage, translateText } from '../services/i18n';
import { useDialogFocus } from '../ui/dialogFocus';
import { ModalFrame } from './ModalFrame';
import { InfoTooltip } from './InfoTooltip';
import type { MarginIntelligenceState } from '../features/ai/marginIntelligenceState';
import { formatMarginSourcesHeading } from '../features/ai/marginIntelligenceCopy';

interface MarginIntelligenceModalProps {
  data: MarginIntelligenceState;
  onClose: () => void;
  onRefresh: () => void;
}

function publishedLabel(timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return translateText('Publication time unavailable');
  const date = new Date(timestamp > 1e12 ? timestamp : timestamp * 1000);
  const locale = getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US';
  return Number.isNaN(date.getTime())
    ? translateText('Publication time unavailable')
    : date.toLocaleString(locale);
}

function relativeSyncLabel(syncedAt?: string, now = Date.now()): string {
  if (!syncedAt) return translateText('Not synced yet');
  const timestamp = Date.parse(syncedAt);
  if (!Number.isFinite(timestamp)) return translateText('Sync time unavailable');
  return `${translateText('Synced')} ${formatRelativeTime(timestamp, now)}`;
}

function dateTimeLabel(value?: string): string {
  if (!value) return translateText('Unavailable');
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')
    : translateText('Unavailable');
}

function relativeSnapshotLabel(value?: string, now = Date.now()): string {
  if (!value) return translateText('Unavailable');
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? formatRelativeTime(timestamp, now) : translateText('Unavailable');
}

function renderInlineMarkdown(text: string) {
  return text.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g).filter(Boolean).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index} class="font-semibold text-slate-50">{part.slice(2, -2)}</strong>;
    if (part.startsWith('*') && part.endsWith('*')) return <em key={index}>{part.slice(1, -1)}</em>;
    if (part.startsWith('`') && part.endsWith('`')) return <code key={index} class="rounded bg-slate-800 px-1 py-0.5 text-cyan-200">{part.slice(1, -1)}</code>;
    return part;
  });
}

function renderAnalysisMarkdown(markdown: string) {
  // Older synced digests may contain inline provider IDs; source cards are the canonical citations.
  const cleanedMarkdown = markdown.replace(/\s*\((?:Yahoo|Yahoo Finance),\s*\d{6,}\)/gi, '');
  const lines = cleanedMarkdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ComponentChildren[] = [];
  let paragraph: string[] = [];
  let listItems: Array<{ text: string; ordered: boolean }> = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      const text = paragraph.join(' ').trim();
      if (text) blocks.push(<p key={`p-${blocks.length}`} class="mb-3 last:mb-0">{renderInlineMarkdown(text)}</p>);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (listItems.length) {
      const ordered = listItems[0].ordered;
      const items = listItems;
      blocks.push(ordered
        ? <ol key={`ol-${blocks.length}`} class="mb-3 list-decimal space-y-1 pl-5">{items.map((item, index) => <li key={index}>{renderInlineMarkdown(item.text)}</li>)}</ol>
        : <ul key={`ul-${blocks.length}`} class="mb-3 list-disc space-y-1 pl-5">{items.map((item, index) => <li key={index}>{renderInlineMarkdown(item.text)}</li>)}</ul>);
      listItems = [];
    }
  };

  lines.forEach((rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      return;
    }
    if (/^---+$/.test(line) || /^\*\*\*$/.test(line)) {
      flushParagraph();
      flushList();
      blocks.push(<hr key={`hr-${blocks.length}`} class="my-4 border-slate-800" />);
      return;
    }
    const heading = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      const className = level <= 2 ? 'mb-2 mt-4 text-base font-bold text-white first:mt-0' : 'mb-2 mt-4 text-sm font-bold text-cyan-100 first:mt-0';
      blocks.push(<h3 key={`h-${blocks.length}`} class={className}>{renderInlineMarkdown(heading[2].replace(/\*\*/g, ''))}</h3>);
      return;
    }
    const bullet = line.match(/^[-*]\s+(.+)$/);
    const numbered = line.match(/^\d+[.)]\s+(.+)$/);
    if (bullet || numbered) {
      flushParagraph();
      const ordered = Boolean(numbered);
      if (listItems.length && listItems[0].ordered !== ordered) flushList();
      listItems.push({ text: (bullet || numbered)![1], ordered });
      return;
    }
    flushList();
    paragraph.push(line);
  });
  flushParagraph();
  flushList();
  return <div class="space-y-1">{blocks}</div>;
}

export function MarginIntelligenceModal({ data, onClose, onRefresh }: MarginIntelligenceModalProps) {
  const now = useSharedUiClock(30_000);
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const coverage = Array.isArray(data.coverage) ? data.coverage : [];
  const reviewStatus = data.reviewStatus ?? (data.loading ? 'refreshing' : data.stale ? 'previous' : 'current');
  const invalidReview = reviewStatus === 'invalid';
  const showAnalysis = !data.loading && !invalidReview && Boolean(data.analysis);
  const citedSourceIds = new Set((data.analysis.match(/\[N\d{1,2}\]/g) || []).map(value => value.slice(1, -1)));
  const citedArticles = data.loading || invalidReview || reviewStatus === 'failed'
    ? []
    : data.articles.filter(article => article.sourceId && citedSourceIds.has(article.sourceId));
  const failedFeedTickers = data.loading || invalidReview
    ? []
    : coverage.filter(item => item.status === 'error').map(item => item.ticker);
  const requestClose = () => { closeRef.current?.(); };
  useDialogFocus(dialogRef, { initialFocusRef: closeButtonRef, onEscape: requestClose });
  return (
    <ModalFrame
      backdropClassName="margin-intelligence-overlay fixed inset-0 z-[1100] flex items-center justify-center bg-slate-950/80 p-2 backdrop-blur-sm sm:p-4"
      dialogClassName="margin-intelligence-dialog flex max-h-[92dvh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-cyan-900/60 bg-slate-950 shadow-2xl"
      dialogRef={dialogRef}
      ariaLabelledBy="marginIntelligenceTitle"
      ariaDescribedBy="marginIntelligenceDescription"
      closeRef={closeRef}
      onClose={onClose}
    >
        <header class="flex items-start justify-between gap-3 border-b border-slate-800 px-4 py-3">
          <div class="min-w-0">
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <div class="text-[10px] font-mono font-bold uppercase tracking-widest text-cyan-400">{translateText('Gemini · Margin Intelligence', getAppLanguage())}</div>
              <InfoTooltip label={translateText('Margin Intelligence', getAppLanguage())}>
                {translateText('Read-only · No broker orders are changed', getAppLanguage())}
              </InfoTooltip>
              <span id="marginIntelligenceDescription" class="sr-only">{translateText('Read-only · No broker orders are changed', getAppLanguage())}</span>
            </div>
            <h2 id="marginIntelligenceTitle" class="mt-1 text-lg font-bold text-white">{data.title}</h2>
            {!data.loading && !invalidReview && <p class="mt-1 truncate text-[10px] text-slate-500" title={`${translateText('Portfolio snapshot', getAppLanguage())}: ${dateTimeLabel(data.snapshotAsOf)} · ${translateText('Synced', getAppLanguage())}: ${dateTimeLabel(data.syncedAt)}`}>
              {translateText('Portfolio snapshot', getAppLanguage())}: {relativeSnapshotLabel(data.snapshotAsOf, now)} · {relativeSyncLabel(data.syncedAt, now)}
            </p>}
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <button type="button" onClick={onRefresh} disabled={data.loading} aria-label={translateText('Refresh margin intelligence', getAppLanguage())} class={'min-h-11 rounded border px-3 py-1.5 text-xs hover:bg-cyan-950/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 disabled:cursor-not-allowed disabled:opacity-50 ' + (invalidReview ? 'border-cyan-500 bg-cyan-900/40 font-bold text-white' : 'border-cyan-800 text-cyan-200')}>{data.loading ? translateText('Refreshing…', getAppLanguage()) : translateText(invalidReview ? 'Refresh review' : '↻ Refresh', getAppLanguage())}</button>
            <button ref={closeButtonRef} type="button" onClick={requestClose} aria-label={translateText('Close margin intelligence', getAppLanguage())} class="min-h-11 rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400">{translateText('Close', getAppLanguage())}</button>
          </div>
        </header>
        <div class="min-h-0 flex-1 overflow-y-auto p-4" role="region" aria-labelledby="marginIntelligenceTitle" tabIndex={0}>
          {invalidReview && !data.loading && <div class="mb-3 rounded-lg border border-rose-700/70 bg-rose-950/30 p-3 text-sm leading-5 text-rose-100" role="alert">
            {translateText('This generated review failed snapshot or evidence validation. Its conclusions and source evidence have been hidden; refresh to generate a current review.', getAppLanguage())}
          </div>}
          {data.stale && reviewStatus === 'previous' && !invalidReview && !data.loading && !data.error && <div class="mb-3 rounded-lg border border-amber-800/60 bg-amber-950/25 p-3 text-xs leading-5 text-amber-200" role="status">
            {translateText('This saved review is from an earlier snapshot. It may not reflect the current portfolio or news.', getAppLanguage())}
          </div>}
          {reviewStatus === 'previous' && !data.stale && !data.loading && !data.error && <div class="mb-3 rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">{translateText('This is a previous saved review, not a current assessment.', getAppLanguage())}</div>}
          {data.loading && <div class="flex items-center gap-3 rounded-lg border border-cyan-900/40 bg-cyan-950/20 p-4 text-sm text-cyan-100" role="status"><span class="h-2 w-2 animate-pulse rounded-full bg-cyan-400" />{translateText('Refreshing portfolio data, news and regenerating the review…', getAppLanguage())}</div>}
          {!data.loading && data.error && !invalidReview && <div class="rounded-lg border border-rose-900/60 bg-rose-950/30 p-3 text-sm text-rose-200" role={reviewStatus === 'failed' ? 'status' : 'alert'}>
            {reviewStatus === 'failed' && <p class="mb-1">{translateText('The AI review could not be refreshed. Findings shown below are deterministic application checks, not a new AI assessment.', getAppLanguage())}</p>}
            <p>{data.error}</p>
            {reviewStatus === 'previous' && data.stale && <p class="mt-2 border-t border-rose-800/60 pt-2 text-xs leading-5 text-rose-100/90">
              {translateText('This saved review is from an earlier snapshot. It may not reflect the current portfolio or news.', getAppLanguage())}
            </p>}
          </div>}
          {!data.loading && reviewStatus === 'failed' && !data.error && <div class="rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">{translateText('The AI review could not be refreshed. Findings shown below are deterministic application checks, not a new AI assessment.', getAppLanguage())}</div>}
          {showAnalysis && <div data-animate-content class="break-words text-sm leading-6 text-slate-200">{renderAnalysisMarkdown(data.analysis)}</div>}
          {failedFeedTickers.length > 0 && <p class="mt-3 rounded border border-amber-900/50 bg-amber-950/20 p-2 text-xs text-amber-200" role="status">
            {translateText('News feeds unavailable for', getAppLanguage())}: {failedFeedTickers.join(', ')}
          </p>}
          {citedArticles.length > 0 && <details class="mt-5 border-t border-slate-800 pt-4">
            <summary class="cursor-pointer text-xs font-bold uppercase tracking-wider text-slate-400">{formatMarginSourcesHeading(citedArticles.length, getAppLanguage())}</summary>
            <ul class="mt-3 space-y-2">
              {citedArticles.map((article, index) => {
                const safeArticleUrl = getSafeNewsArticleUrl(article.url);
                return (
                  <li key={article.url + index} data-animate-content class="rounded-lg border border-slate-800 bg-slate-900/50 p-3">
                    <div class="mb-1 flex flex-wrap items-center gap-2 text-[10px] text-slate-500"><span class="font-bold text-cyan-300">{article.ticker}</span>{article.sourceId && <span class="rounded border border-cyan-900/70 px-1 text-cyan-200">[{article.sourceId}]</span>}<span>{article.source || translateText('News source', getAppLanguage())}</span><span>{publishedLabel(article.publishedAt)}</span></div>
                    {safeArticleUrl ? <a href={safeArticleUrl} target="_blank" rel="noopener noreferrer" class="text-sm font-semibold text-slate-100 underline decoration-slate-600 underline-offset-2 hover:text-cyan-300">{article.headline}</a> : <p class="text-sm font-semibold text-slate-100">{article.headline}</p>}
                    {article.summary && <p class="mt-1 text-xs leading-5 text-slate-400">{article.summary}</p>}
                  </li>
                );
              })}
            </ul>
          </details>}
        </div>
        <footer class="border-t border-slate-800 px-4 py-3 text-[10px] leading-4 text-slate-500">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <InfoTooltip label={translateText('AI data use and storage', getAppLanguage())} align="end">
              <p>{translateText('AI-generated analysis can be wrong or incomplete. Verify material facts from original sources. This is not personalized financial advice; use your own judgment before changing a position.', getAppLanguage())}</p>
              <p class="mt-2">{translateText('When a Margin Intelligence review is generated, selected portfolio facts and up to 12 recent news headlines and summaries are sent to Google Gemini. The generated review and selected source metadata are saved as an encrypted cloud digest.', getAppLanguage())}</p>
            </InfoTooltip>
          </div>
        </footer>
      </ModalFrame>
  );
}
