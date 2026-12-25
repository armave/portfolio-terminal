import {
  fetchMarketNews,
  loadSyncedMarginDigest,
  proxyFetch,
  saveSyncedMarginDigest,
  type SyncedMarginDigest
} from '../../services/api';
import type { BoardState } from '../../types/portfolio';
import { createLatestRequestGuard } from '../../utils/requestGeneration';
import {
  buildMarginReviewPrompt,
  fingerprintMarginReviewSnapshot,
  getMarginDigestFreshness,
  MARGIN_REVIEW_PROMPT_VERSION,
  normalizeMarginReviewTicker,
  normalizeMarginReviewAnalysis,
  selectMarginReviewNews,
  type MarginNewsFetchResult
} from './marginIntelligence';
import { buildMarginReviewContext } from './marginIntelligenceContext';
import { buildMarginReviewFindings } from './marginIntelligenceFindings';
import {
  getMatchingMarginIntelligenceState,
  type MarginIntelligenceState
} from './marginIntelligenceState';

const MARGIN_INTELLIGENCE_GEMINI_TIMEOUT_MS = 55_000;

interface MarginIntelligenceRequestDetail {
  ticker?: string;
  refresh?: boolean;
}

type MarginIntelligenceStateUpdate =
  | MarginIntelligenceState
  | null
  | ((current: MarginIntelligenceState | null) => MarginIntelligenceState | null);

type MarginIntelligenceStateSetter = (next: MarginIntelligenceStateUpdate) => void;

export interface MarginIntelligenceRuntimeDependencies {
  canViewMarginDesk: () => boolean;
  getPortfolioState: () => BoardState;
  refreshIntervalMs: number;
  setState: MarginIntelligenceStateSetter;
  translate: (message: string) => string;
  buildContext?: typeof buildMarginReviewContext;
  fingerprint?: typeof fingerprintMarginReviewSnapshot;
  loadDigest?: typeof loadSyncedMarginDigest;
  saveDigest?: typeof saveSyncedMarginDigest;
  fetchNews?: typeof fetchMarketNews;
  generateAnalysis?: (prompt: string) => Promise<string>;
  now?: () => number;
  nowIso?: () => string;
}

export interface MarginIntelligenceRuntime {
  handleRequest(detail?: MarginIntelligenceRequestDetail): Promise<void>;
  dispose(): void;
}

async function generateGeminiAnalysis(prompt: string): Promise<string> {
  const response = await proxyFetch('gemini', {}, {
    method: 'POST',
    body: JSON.stringify({ prompt, model: 'gemini-3.8-flash' }),
    cache: 'no-store',
    timeoutMs: MARGIN_INTELLIGENCE_GEMINI_TIMEOUT_MS
  });
  const responseRecord = response && typeof response === 'object' && !Array.isArray(response)
    ? response as Record<string, unknown>
    : null;
  const candidates = Array.isArray(responseRecord?.candidates) ? responseRecord.candidates : [];
  const firstCandidate = candidates[0] && typeof candidates[0] === 'object' && !Array.isArray(candidates[0])
    ? candidates[0] as Record<string, unknown>
    : null;
  const content = firstCandidate?.content && typeof firstCandidate.content === 'object' && !Array.isArray(firstCandidate.content)
    ? firstCandidate.content as Record<string, unknown>
    : null;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const analysis = parts
    .map((part) => {
      const record = part && typeof part === 'object' && !Array.isArray(part)
        ? part as Record<string, unknown>
        : null;
      return String(record?.text || '');
    })
    .filter(Boolean).join('\n\n');
  const responseError = responseRecord?.error && typeof responseRecord.error === 'object' && !Array.isArray(responseRecord.error)
    ? responseRecord.error as Record<string, unknown>
    : null;
  if (!analysis) throw new Error(String(responseError?.message || responseRecord?.error || 'Gemini returned an empty analysis.'));
  return analysis;
}

/**
 * Owns request ordering, cache reuse, news/AI orchestration, snapshot validation,
 * and digest persistence for the Margin Intelligence feature.
 */
export function createMarginIntelligenceRuntime(
  dependencies: MarginIntelligenceRuntimeDependencies
): MarginIntelligenceRuntime {
  const requestGuard = createLatestRequestGuard();
  const buildContext = dependencies.buildContext ?? buildMarginReviewContext;
  const fingerprint = dependencies.fingerprint ?? fingerprintMarginReviewSnapshot;
  const loadDigest = dependencies.loadDigest ?? loadSyncedMarginDigest;
  const saveDigest = dependencies.saveDigest ?? saveSyncedMarginDigest;
  const fetchNews = dependencies.fetchNews ?? fetchMarketNews;
  const generateAnalysis = dependencies.generateAnalysis ?? generateGeminiAnalysis;
  const now = dependencies.now ?? Date.now;
  const nowIso = dependencies.nowIso ?? (() => new Date(now()).toISOString());

  const processRequest = async (
    detail: MarginIntelligenceRequestDetail | undefined,
    snapshotRetry: number
  ): Promise<void> => {
    if (!dependencies.canViewMarginDesk()) return;

    // Begin before validation or async work so even invalid newer requests supersede old ones.
    const requestId = requestGuard.begin();
    const requestedTicker = normalizeMarginReviewTicker(detail?.ticker);
    const reviewInput = buildContext(
      dependencies.getPortfolioState(),
      requestedTicker || null,
      now(),
      dependencies.refreshIntervalMs
    );
    const { allPositions, focusPosition } = reviewInput;
    const eligibleFindings = buildMarginReviewFindings(
      reviewInput.portfolioContext,
      dependencies.translate
    );

    if (requestedTicker && !focusPosition) {
      dependencies.setState({
        title: requestedTicker + ' · Position Review',
        scope: 'position',
        ticker: requestedTicker,
        loading: false,
        analysis: '',
        articles: [],
        reviewStatus: 'failed',
        error: 'No active margin position was found for ' + requestedTicker + '. Select an active margin ticker and try again.'
      });
      return;
    }

    const isPortfolio = !requestedTicker;
    const scope: 'portfolio' | 'position' = isPortfolio ? 'portfolio' : 'position';
    const requestIdentity = { scope, ...(requestedTicker ? { ticker: requestedTicker } : {}) };
    const title = isPortfolio ? 'Portfolio-wide Margin Review' : requestedTicker + ' · Position Review';
    const digestKey = isPortfolio ? 'portfolio' : 'position:' + requestedTicker;

    dependencies.setState((current) => {
      const previous = getMatchingMarginIntelligenceState(current, requestIdentity);
      const hasPreviousResult = Boolean(previous?.analysis && previous.reviewStatus !== 'invalid' && previous.reviewStatus !== 'failed');
      return {
        title,
        scope,
        ...(requestedTicker ? { ticker: requestedTicker } : {}),
        loading: true,
        analysis: hasPreviousResult ? previous?.analysis || '' : '',
        articles: hasPreviousResult ? previous?.articles || [] : [],
        ...(hasPreviousResult && previous?.coverage ? { coverage: previous.coverage } : {}),
        ...(hasPreviousResult && previous?.stale !== undefined ? { stale: previous.stale } : { stale: false }),
        ...(hasPreviousResult && previous?.staleReasons ? { staleReasons: previous.staleReasons } : {}),
        ...(hasPreviousResult && previous?.snapshotAsOf ? { snapshotAsOf: previous.snapshotAsOf } : {}),
        ...(hasPreviousResult && previous?.syncedAt ? { syncedAt: previous.syncedAt } : {}),
        ...(hasPreviousResult && previous?.digestRevision !== undefined ? { digestRevision: previous.digestRevision } : {}),
        reviewStatus: hasPreviousResult ? 'previous' : 'refreshing'
      };
    });

    try {
      const snapshotFingerprint = await fingerprint(reviewInput.snapshotIdentity);
      const cached = await loadDigest(digestKey);
      if (!requestGuard.isCurrent(requestId)) return;

      const latestCacheInput = buildContext(
        dependencies.getPortfolioState(),
        requestedTicker || null,
        now(),
        dependencies.refreshIntervalMs
      );
      const latestCacheFingerprint = await fingerprint(latestCacheInput.snapshotIdentity);
      if (!requestGuard.isCurrent(requestId)) return;

      if (cached?.digest.validationStatus === 'invalid' && !detail?.refresh) {
        dependencies.setState({
          title,
          scope,
          ...(requestedTicker ? { ticker: requestedTicker } : {}),
          loading: false,
          analysis: '',
          articles: [],
          coverage: [],
          stale: true,
          staleReasons: ['snapshot-changed'],
          reviewStatus: 'invalid',
          ...(cached.digest.snapshotAsOf ? { snapshotAsOf: cached.digest.snapshotAsOf } : {}),
          error: dependencies.translate('This generated review failed snapshot or evidence validation. Its conclusions and source evidence have been hidden; refresh to generate a current review.')
        });
        return;
      }

      if (cached && !detail?.refresh) {
        const freshness = getMarginDigestFreshness(cached.digest, latestCacheFingerprint, now());
        if (!freshness.reasons.includes('prompt-changed') || cached.migrationStatus === 'pending') {
          dependencies.setState({
            title: cached.digest.title || title,
            scope: cached.digest.scope,
            ...(cached.digest.ticker ? { ticker: cached.digest.ticker } : {}),
            loading: false,
            analysis: cached.digest.analysis,
            articles: cached.digest.articles,
            ...(cached.digest.coverage ? { coverage: cached.digest.coverage } : {}),
            stale: freshness.stale,
            staleReasons: freshness.reasons,
            reviewStatus: freshness.stale ? 'previous' : 'current',
            ...(cached.digest.snapshotAsOf ? { snapshotAsOf: cached.digest.snapshotAsOf } : {}),
            syncedAt: cached.digest.syncedAt,
            digestRevision: cached.revision,
            ...(cached.migrationStatus === 'pending' ? {
              error: dependencies.translate('This saved Margin Intelligence review still needs an encryption upgrade. Retry the migration from Settings.')
            } : {})
          });
          return;
        }
      }

      if (cached) {
        const freshness = getMarginDigestFreshness(cached.digest, latestCacheFingerprint, now());
        dependencies.setState({
          title: cached.digest.title || title,
          scope: cached.digest.scope,
          ...(cached.digest.ticker ? { ticker: cached.digest.ticker } : {}),
          loading: true,
          analysis: cached.digest.analysis,
          articles: cached.digest.articles,
          ...(cached.digest.coverage ? { coverage: cached.digest.coverage } : {}),
          stale: freshness.stale,
          staleReasons: freshness.reasons,
          reviewStatus: 'previous',
          ...(cached.digest.snapshotAsOf ? { snapshotAsOf: cached.digest.snapshotAsOf } : {}),
          syncedAt: cached.digest.syncedAt,
          digestRevision: cached.revision
        });
      }

      const findingTickers = new Set(eligibleFindings
        .filter(finding => finding.ticker !== 'PORTFOLIO')
        .map(finding => finding.ticker));
      const newsPositions = allPositions.filter(position =>
        findingTickers.has(normalizeMarginReviewTicker(position.ticker))
      );
      const newsResults: MarginNewsFetchResult[] = await Promise.all(newsPositions.map(async position => {
        try {
          const items = await fetchNews(position.ticker, true);
          return {
            ticker: position.ticker,
            fetchedAt: nowIso(),
            items: Array.isArray(items) ? items : []
          };
        } catch (error) {
          return {
            ticker: position.ticker,
            fetchedAt: nowIso(),
            items: [],
            error: error instanceof Error ? error.message : 'News provider request failed.'
          };
        }
      }));
      if (!requestGuard.isCurrent(requestId)) return;

      const { articles, coverage } = eligibleFindings.length
        ? selectMarginReviewNews(newsResults, reviewInput.priorityTickers)
        : { articles: [], coverage: [] };
      let generatedAnalysis = '';
      if (eligibleFindings.length > 0) {
        const prompt = buildMarginReviewPrompt(
          reviewInput.portfolioContext,
          coverage,
          articles,
          eligibleFindings
        );
        generatedAnalysis = await generateAnalysis(prompt);
      }
      const analysis = normalizeMarginReviewAnalysis(
        generatedAnalysis,
        reviewInput.portfolioContext,
        articles,
        dependencies.translate,
        eligibleFindings
      );
      if (!requestGuard.isCurrent(requestId)) return;

      const latestInput = buildContext(
        dependencies.getPortfolioState(),
        requestedTicker || null,
        now(),
        dependencies.refreshIntervalMs
      );
      const latestFingerprint = await fingerprint(latestInput.snapshotIdentity);
      if (!requestGuard.isCurrent(requestId)) return;

      if (latestFingerprint !== snapshotFingerprint) {
        if (snapshotRetry < 1) {
          await processRequest({ ...detail, refresh: true }, snapshotRetry + 1);
          return;
        }
        dependencies.setState((current) => {
          const previous = getMatchingMarginIntelligenceState(current, requestIdentity);
          const previousDigest = cached?.digest.validationStatus === 'invalid' ? null : cached?.digest;
          const previousAnalysis = previousDigest?.analysis ||
            (previous?.reviewStatus !== 'invalid' && previous?.reviewStatus !== 'failed' ? previous?.analysis || '' : '');
          const hasPreviousResult = Boolean(previousAnalysis);
          return {
            title,
            scope,
            ...(requestedTicker ? { ticker: requestedTicker } : {}),
            loading: false,
            analysis: previousAnalysis,
            articles: previousDigest?.articles || (hasPreviousResult ? previous?.articles || [] : []),
            ...(previousDigest?.coverage ? { coverage: previousDigest.coverage } :
              (hasPreviousResult && previous?.coverage ? { coverage: previous.coverage } : { coverage: [] })),
            stale: true,
            staleReasons: ['snapshot-changed'],
            reviewStatus: hasPreviousResult ? 'previous' : 'invalid',
            ...((previousDigest?.snapshotAsOf || previous?.snapshotAsOf)
              ? { snapshotAsOf: previousDigest?.snapshotAsOf || previous?.snapshotAsOf }
              : {}),
            ...((previousDigest?.syncedAt || previous?.syncedAt)
              ? { syncedAt: previousDigest?.syncedAt || previous?.syncedAt }
              : {}),
            ...(previousDigest ? { digestRevision: cached?.revision } :
              (previous?.digestRevision !== undefined ? { digestRevision: previous.digestRevision } : {})),
            error: 'The portfolio changed while this review was being generated. Refresh to review the current snapshot.'
          };
        });
        return;
      }

      const syncedAt = nowIso();
      const digest: SyncedMarginDigest = {
        key: digestKey,
        title,
        scope,
        ...(requestedTicker ? { ticker: requestedTicker } : {}),
        analysis,
        articles,
        coverage,
        snapshotFingerprint,
        snapshotAsOf: reviewInput.portfolioContext.asOf,
        promptVersion: MARGIN_REVIEW_PROMPT_VERSION,
        syncedAt
      };
      const nextRevision = await saveDigest(digest, cached?.revision ?? 0);
      if (!requestGuard.isCurrent(requestId)) return;

      const postSaveInput = buildContext(
        dependencies.getPortfolioState(),
        requestedTicker || null,
        now(),
        dependencies.refreshIntervalMs
      );
      const postSaveFingerprint = await fingerprint(postSaveInput.snapshotIdentity);
      if (!requestGuard.isCurrent(requestId)) return;
      const freshness = getMarginDigestFreshness(digest, postSaveFingerprint, now());
      if (freshness.stale) {
        const previousDigest = cached?.digest.validationStatus === 'invalid' ? null : cached?.digest;
        let recoveryRevision: number | undefined;
        const invalidDigest: SyncedMarginDigest = {
          key: digestKey,
          title,
          scope,
          ...(requestedTicker ? { ticker: requestedTicker } : {}),
          analysis: '',
          articles: [],
          coverage: [],
          snapshotFingerprint,
          snapshotAsOf: reviewInput.portfolioContext.asOf,
          promptVersion: MARGIN_REVIEW_PROMPT_VERSION,
          validationStatus: 'invalid',
          syncedAt
        };
        try {
          if (previousDigest) {
            // Restore only against the revision just written; a concurrent newer
            // writer wins and is never overwritten by this rollback.
            recoveryRevision = await saveDigest(previousDigest, nextRevision);
          } else {
            // Never leave a generated conclusion in the current digest slot.
            recoveryRevision = await saveDigest(invalidDigest, nextRevision);
          }
        } catch {
          // Retry the invalidation marker if the restore failed transiently.
          // A revision conflict still protects any newer concurrent writer.
          try {
            recoveryRevision = await saveDigest(invalidDigest, nextRevision);
          } catch {
            // The invalid analysis stays hidden in this request either way.
          }
        }
        if (!requestGuard.isCurrent(requestId)) return;
        dependencies.setState((current) => {
          const previous = getMatchingMarginIntelligenceState(current, requestIdentity);
          const previousAnalysis = previousDigest?.analysis ||
            (previous?.reviewStatus !== 'invalid' && previous?.reviewStatus !== 'failed' ? previous?.analysis || '' : '');
          const hasPreviousResult = Boolean(previousAnalysis);
          return {
            title,
            scope,
            ...(requestedTicker ? { ticker: requestedTicker } : {}),
            loading: false,
            analysis: previousAnalysis,
            articles: previousDigest?.articles || (hasPreviousResult ? previous?.articles || [] : []),
            ...(previousDigest?.coverage ? { coverage: previousDigest.coverage } :
              (hasPreviousResult && previous?.coverage ? { coverage: previous.coverage } : { coverage: [] })),
            stale: true,
            staleReasons: freshness.reasons,
            reviewStatus: hasPreviousResult ? 'previous' : 'invalid',
            snapshotAsOf: previousDigest?.snapshotAsOf || previous?.snapshotAsOf || reviewInput.portfolioContext.asOf,
            ...((previousDigest?.syncedAt || previous?.syncedAt)
              ? { syncedAt: previousDigest?.syncedAt || previous?.syncedAt }
              : {}),
            ...(hasPreviousResult && recoveryRevision !== undefined
              ? { digestRevision: recoveryRevision }
              : hasPreviousResult && previousDigest && cached
                ? { digestRevision: cached.revision }
                : hasPreviousResult && previous?.digestRevision !== undefined
                  ? { digestRevision: previous.digestRevision }
                  : {}),
            error: 'The portfolio changed while the review was being saved. Refresh to review the current snapshot.'
          };
        });
        return;
      }
      dependencies.setState({
        title,
        scope,
        ...(requestedTicker ? { ticker: requestedTicker } : {}),
        loading: false,
        analysis,
        articles,
        coverage,
        snapshotAsOf: reviewInput.portfolioContext.asOf,
        stale: false,
        staleReasons: [],
        reviewStatus: 'current',
        syncedAt,
        digestRevision: nextRevision
      });
    } catch (error) {
      if (!requestGuard.isCurrent(requestId)) return;
      const message = error instanceof Error ? error.message : 'Could not load or save the synced Gemini margin review.';
      const displayMessage = dependencies.translate(message);
      dependencies.setState((current) => {
        const previous = getMatchingMarginIntelligenceState(current, requestIdentity);
        return {
          title,
          scope,
          ...(requestedTicker ? { ticker: requestedTicker } : {}),
          loading: false,
          analysis: previous?.analysis || normalizeMarginReviewAnalysis(
            '',
            reviewInput.portfolioContext,
            [],
            dependencies.translate,
            eligibleFindings
          ),
          articles: previous?.articles || [],
          ...(previous?.coverage ? { coverage: previous.coverage } : {}),
          ...(previous?.stale !== undefined ? { stale: previous.stale } : {}),
          ...(previous?.staleReasons ? { staleReasons: previous.staleReasons } : {}),
          ...(previous?.snapshotAsOf ? { snapshotAsOf: previous.snapshotAsOf } : {}),
          ...(previous?.syncedAt ? { syncedAt: previous.syncedAt } : {}),
          ...(previous?.digestRevision !== undefined ? { digestRevision: previous.digestRevision } : {}),
          reviewStatus: previous?.analysis && previous.reviewStatus !== 'invalid' && previous.reviewStatus !== 'failed'
            ? 'previous'
            : 'failed',
          error: displayMessage
        };
      });
    }
  };

  return {
    handleRequest: (detail) => processRequest(detail, 0),
    dispose: () => requestGuard.invalidate()
  };
}
