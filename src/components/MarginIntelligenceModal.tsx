import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { formatRelativeTime } from '../utils/relativeTime';
import { getSafeNewsArticleUrl } from '../features/quotes/marketInsightsContent';
import { getAppLanguage, translateText } from '../services/i18n';
import { useDialogFocus } from '../ui/dialogFocus';
import { ModalFrame } from './ModalFrame';
import { InfoDisclosure } from './InfoDisclosure';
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
  const [now, setNow] = useState(Date.now());
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const coverage = Array.isArray(data.coverage) ? data.coverage : [];
  const reviewStatus = data.reviewStatus ?? (data.loading ? 'refreshing' : data.stale ? 'previous' : 'current');
  const invalidReview = reviewStatus === 'invalid';
  const showAnalysis = !invalidReview && Boolean(data.analysis);
  const citedSourceIds = new Set((data.analysis.match(/\[N\d{1,2}\]/g) || []).map(value => value.slice(1, -1)));
  const citedArticles = invalidReview || reviewStatus === 'failed'
    ? []
    : data.articles.filter(article => article.sourceId && citedSourceIds.has(article.sourceId));
  const failedFeedTickers = invalidReview ? [] : coverage.filter(item => item.status === 'error').map(item => item.ticker);
  const requestClose = () => { closeRef.current?.(); };
  useDialogFocus(dialogRef, { initialFocusRef: closeButtonRef, onEscape: requestClose });
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, []);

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
            <div class="text-[10px] font-mono font-bold uppercase tracking-widest text-cyan-400">{translateText('Gemini · Margin Intelligence', getAppLanguage())}</div>
            <h2 id="marginIntelligenceTitle" class="mt-1 text-lg font-bold text-white">{data.title}</h2>
            <p id="marginIntelligenceDescription" class="mt-1 text-xs text-slate-400">{translateText('Read-only · No broker orders are changed', getAppLanguage())}</p>
            <InfoDisclosure label={translateText('AI data use and storage', getAppLanguage())} className="mt-2">
              <p>{translateText('When a Margin Intelligence review is generated, selected portfolio facts and up to 12 recent news headlines and summaries are sent to Google Gemini. The generated review and selected source metadata are saved as an encrypted cloud digest.', getAppLanguage())}</p>
            </InfoDisclosure>
            {!invalidReview && <p class="mt-1 text-[11px] text-slate-500" title={data.syncedAt ? new Date(data.syncedAt).toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US') : translateText('No server-synced digest yet', getAppLanguage())}>{relativeSyncLabel(data.syncedAt, now)}{data.syncedAt ? ` · ${new Date(data.syncedAt).toLocaleString(getAppLanguage() === 'ru' ? 'ru-RU' : 'en-US')}` : ''}</p>}
            <p class="mt-1 text-[11px] text-slate-500">{translateText('Portfolio snapshot', getAppLanguage())}: {dateTimeLabel(data.snapshotAsOf)}</p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <button type="button" onClick={onRefresh} disabled={data.loading} aria-label={translateText('Refresh margin intelligence', getAppLanguage())} class={'min-h-11 rounded border px-3 py-1.5 text-xs hover:bg-cyan-950/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 disabled:cursor-not-allowed disabled:opacity-50 ' + (invalidReview ? 'border-cyan-500 bg-cyan-900/40 font-bold text-white' : 'border-cyan-800 text-cyan-200')}>{data.loading ? translateText('Refreshing…', getAppLanguage()) : translateText(invalidReview ? 'Refresh review' : '↻ Refresh', getAppLanguage())}</button>
            <button ref={closeButtonRef} type="button" onClick={requestClose} aria-label={translateText('Close margin intelligence', getAppLanguage())} class="min-h-11 rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400">{translateText('Close', getAppLanguage())}</button>
          </div>
        </header>
        <div class="min-h-0 flex-1 overflow-y-auto p-4" role="region" aria-labelledby="marginIntelligenceTitle" tabIndex={0}>
          {invalidReview && <div class="mb-3 rounded-lg border border-rose-700/70 bg-rose-950/30 p-4 text-sm leading-6 text-rose-100" role="alert">
            <p class="font-semibold">{translateText('This generated review failed snapshot or evidence validation. Its conclusions and source evidence have been hidden; refresh to generate a current review.', getAppLanguage())}</p>
            {data.staleReasons?.includes('snapshot-changed') && <span class="mt-1 block text-xs">{translateText('The portfolio facts have changed since this review was generated.', getAppLanguage())}</span>}
            {data.staleReasons?.includes('news-old') && <span class="mt-1 block text-xs">{translateText('The news evidence is more than 24 hours old or its timestamp is unavailable.', getAppLanguage())}</span>}
            {data.staleReasons?.includes('metadata-missing') && <span class="mt-1 block text-xs">{translateText('This review predates the current evidence and freshness metadata.', getAppLanguage())}</span>}
          </div>}
          {data.stale && !invalidReview && <div class="mb-3 rounded-lg border border-amber-800/60 bg-amber-950/25 p-3 text-xs leading-5 text-amber-200" role="status">
            {translateText('This saved review is from an earlier snapshot. It may not reflect the current portfolio or news.', getAppLanguage())}
            {data.staleReasons?.includes('snapshot-changed') && <span class="block">{translateText('The portfolio facts have changed since this review was generated.', getAppLanguage())}</span>}
            {data.staleReasons?.includes('prompt-changed') && <span class="block">{translateText('The review instructions have changed since this analysis was generated.', getAppLanguage())}</span>}
            {data.staleReasons?.includes('news-old') && <span class="block">{translateText('The news evidence is more than 24 hours old or its timestamp is unavailable.', getAppLanguage())}</span>}
            {data.staleReasons?.includes('metadata-missing') && <span class="block">{translateText('This review predates the current evidence and freshness metadata.', getAppLanguage())}</span>}
          </div>}
          {reviewStatus === 'previous' && !data.stale && <div class="mb-3 rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">{translateText('This is a previous saved review, not a current assessment.', getAppLanguage())}</div>}
          {reviewStatus === 'current' && !data.loading && <div class="mb-3 rounded-lg border border-emerald-900/40 bg-emerald-950/15 p-3 text-xs text-emerald-200" role="status">{translateText('This review was validated against the current portfolio snapshot and available evidence.', getAppLanguage())}</div>}
          {reviewStatus === 'failed' && <div class="mb-3 rounded-lg border border-amber-800/50 bg-amber-950/20 p-3 text-xs text-amber-200" role="status">{translateText('The AI review could not be refreshed. Findings shown below are deterministic application checks, not a new AI assessment.', getAppLanguage())}</div>}
          {data.loading && <div class="flex items-center gap-3 rounded-lg border border-cyan-900/40 bg-cyan-950/20 p-4 text-sm text-cyan-100" role="status"><span class="h-2 w-2 animate-pulse rounded-full bg-cyan-400" />{translateText('Refreshing portfolio data, news and regenerating the review…', getAppLanguage())}</div>}
          {data.error && !invalidReview && <div class="rounded-lg border border-rose-900/60 bg-rose-950/30 p-3 text-sm text-rose-200">{data.error}</div>}
          {showAnalysis && <div data-animate-content class="break-words text-sm leading-6 text-slate-200">{renderAnalysisMarkdown(data.analysis)}</div>}
          {failedFeedTickers.length > 0 && <p class="mt-3 rounded border border-amber-900/50 bg-amber-950/20 p-2 text-xs text-amber-200" role="status">
            {translateText('News feeds unavailable for', getAppLanguage())}: {failedFeedTickers.join(', ')}
          </p>}
          {citedArticles.length > 0 && <section class="mt-5 border-t border-slate-800 pt-4">
            <h3 class="mb-2 text-xs font-bold uppercase tracking-wider text-slate-400">{formatMarginSourcesHeading(citedArticles.length, getAppLanguage())}</h3>
            <ul class="space-y-2">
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
          </section>}
        </div>
        <footer class="border-t border-slate-800 px-4 py-3 text-[10px] leading-4 text-slate-500">{translateText('AI-generated analysis can be wrong or incomplete. Verify material facts from original sources. This is not personalized financial advice; use your own judgment before changing a position.', getAppLanguage())}</footer>
      </ModalFrame>
  );
}
