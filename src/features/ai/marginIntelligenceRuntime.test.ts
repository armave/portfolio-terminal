import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createBlankPortfolioState } from '../../store/portfolioDefaults';
import type { MarginIntelligenceState } from './marginIntelligenceState';
import { createMarginIntelligenceRuntime } from './marginIntelligenceRuntime';
import { MARGIN_REVIEW_PROMPT_VERSION } from './marginIntelligence';

function createSnapshot() {
  const snapshot = createBlankPortfolioState(Date.UTC(2026, 10, 11, 8, 0, 0));
  snapshot.balance = 1_000;
  snapshot.positions = {
    AAPL: {
      ticker: 'AAPL',
      shares: 2,
      currentPrice: 100,
      pt: 120,
      commBuy: 1,
      quoteSource: 'Example',
      quoteUpdatedAt: Date.UTC(2026, 10, 11, 8, 0, 0),
      quoteDetails: { sourceTimestamp: Date.UTC(2026, 10, 11, 8, 0, 0), freshness: 'fresh' },
      tranches: [{ qty: 2, price: 80, date: '2026-01-01' }]
    }
  };
  snapshot.brokerAccountInfo = {
    loaded: true,
    balances: [],
    positions: [{
      ticker: 'AAPL.US',
      name: 'Apple',
      quantity: 3,
      currency: 'USD',
      marketPrice: 100,
      marketValue: 300,
      averagePrice: 80,
      profitClose: null,
      accountPositionId: 1,
      direction: 'long'
    }],
    status: 'current',
    provider: 'freedom-tradenet',
    quality: 'complete',
    snapshotQuality: 'complete',
    source: 'rest',
    receivedAt: Date.UTC(2026, 10, 11, 8, 0, 0),
    observedAt: Date.UTC(2026, 10, 11, 8, 0, 0)
  };
  return snapshot;
}

function createStateRecorder() {
  let state: MarginIntelligenceState | null = null;
  const setState = vi.fn((next: MarginIntelligenceState | null | ((current: MarginIntelligenceState | null) => MarginIntelligenceState | null)) => {
    state = typeof next === 'function' ? next(state) : next;
  });
  return { setState, getState: () => state };
}

describe('Margin Intelligence runtime', () => {
  const now = Date.UTC(2026, 10, 11, 8, 0, 0);
  const nowIso = () => new Date(now).toISOString();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads a saved review without refetching news and preserves its stale/migration warnings', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const loadDigest = vi.fn().mockResolvedValue({
      digest: {
        key: 'position:AAPL',
        title: 'AAPL · Position Review',
        scope: 'position',
        ticker: 'AAPL',
        analysis: 'Saved analysis',
        articles: [],
        coverage: [],
        snapshotFingerprint: 'cached-fingerprint',
        snapshotAsOf: nowIso(),
        promptVersion: MARGIN_REVIEW_PROMPT_VERSION - 1,
        syncedAt: nowIso()
      },
      revision: 4,
      migrationStatus: 'pending'
    });
    const fetchNews = vi.fn();
    const generateAnalysis = vi.fn();

    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: (message) => 'translated:' + message,
      loadDigest,
      fetchNews,
      generateAnalysis,
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'aapl.us' });

    expect(loadDigest).toHaveBeenCalledWith('position:AAPL');
    expect(fetchNews).not.toHaveBeenCalled();
    expect(generateAnalysis).not.toHaveBeenCalled();
    expect(recorder.getState()).toMatchObject({
      scope: 'position',
      ticker: 'AAPL',
      analysis: 'Saved analysis',
      digestRevision: 4,
      stale: true,
      reviewStatus: 'previous',
      staleReasons: ['snapshot-changed', 'prompt-changed'],
      error: expect.stringContaining('translated:')
    });
    runtime.dispose();
  });

  it('fetches evidence, generates analysis, validates the snapshot, and saves a new digest', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const fetchNews = vi.fn().mockResolvedValue([
      { headline: 'AAPL company update', source: 'Example', url: 'https://news.test/aapl', datetime: Math.floor(now / 1_000) - 60 }
    ]);
    const generateAnalysis = vi.fn().mockResolvedValue(JSON.stringify({ explanations: [{
      findingId: 'broker-quantity-discrepancy:AAPL',
      explanation: 'The records do not agree on the position quantity.',
      sourceIds: ['N1']
    }] }));
    const saveDigest = vi.fn().mockResolvedValue(5);

    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: (message) => message,
      loadDigest: vi.fn().mockResolvedValue(null),
      saveDigest,
      fetchNews,
      generateAnalysis,
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(fetchNews).toHaveBeenCalledWith('AAPL', true);
    expect(generateAnalysis).toHaveBeenCalledOnce();
    expect(generateAnalysis.mock.calls[0][0]).toContain('PORTFOLIO DATA');
    expect(saveDigest).toHaveBeenCalledOnce();
    expect(saveDigest.mock.calls[0][0]).toMatchObject({
      key: 'position:AAPL',
      ticker: 'AAPL',
      analysis: expect.stringContaining('Complete broker snapshot differs from app total shares'),
      promptVersion: MARGIN_REVIEW_PROMPT_VERSION,
      snapshotAsOf: nowIso()
    });
    expect(recorder.getState()).toMatchObject({
      scope: 'position',
      ticker: 'AAPL',
      loading: false,
      analysis: expect.stringContaining('Complete broker snapshot differs from app total shares'),
      digestRevision: 5,
      stale: false,
      reviewStatus: 'current'
    });
    runtime.dispose();
  });

  it('stores a legitimate zero-finding review without calling Gemini or news providers', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    snapshot.brokerAccountInfo!.positions[0].quantity = 2;
    const fetchNews = vi.fn();
    const generateAnalysis = vi.fn();
    const saveDigest = vi.fn().mockResolvedValue(6);
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: message => message,
      loadDigest: vi.fn().mockResolvedValue(null),
      saveDigest,
      fetchNews,
      generateAnalysis,
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(fetchNews).not.toHaveBeenCalled();
    expect(generateAnalysis).not.toHaveBeenCalled();
    expect(saveDigest).toHaveBeenCalledOnce();
    expect(saveDigest.mock.calls[0][0]).toMatchObject({
      analysis: 'No material finding met the evidence requirements.',
      articles: [],
      coverage: [],
      promptVersion: MARGIN_REVIEW_PROMPT_VERSION
    });
    expect(recorder.getState()).toMatchObject({
      loading: false,
      analysis: 'No material finding met the evidence requirements.',
      stale: false,
      reviewStatus: 'current'
    });
    runtime.dispose();
  });

  it('shows deterministic application findings when Gemini times out and no prior digest exists', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const saveDigest = vi.fn();
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: message => message === 'Request timed out after 40 seconds.' ? 'translated provider timeout' : message,
      loadDigest: vi.fn().mockResolvedValue(null),
      saveDigest,
      fetchNews: vi.fn().mockResolvedValue([]),
      generateAnalysis: vi.fn().mockRejectedValue(new Error('Request timed out after 40 seconds.')),
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(saveDigest).not.toHaveBeenCalled();
    expect(recorder.getState()).toMatchObject({
      ticker: 'AAPL',
      loading: false,
      analysis: expect.stringContaining('Complete broker snapshot differs from app total shares'),
      reviewStatus: 'failed',
      error: 'translated provider timeout'
    });
    runtime.dispose();
  });


  it('keeps saved reviews with missing publication timestamps explicitly previous', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const loadDigest = vi.fn().mockResolvedValue({
      digest: {
        key: 'position:AAPL',
        title: 'AAPL · Position Review',
        scope: 'position',
        ticker: 'AAPL',
        analysis: 'Saved analysis with an undated citation [N1]',
        articles: [{
          sourceId: 'N1',
          ticker: 'AAPL',
          headline: 'Undated market news',
          source: 'Example',
          url: 'https://news.test/undated'
        }],
        coverage: [{
          ticker: 'AAPL',
          status: 'loaded',
          fetchedAt: nowIso(),
          availableArticleCount: 1,
          selectedArticleCount: 1
        }],
        snapshotFingerprint: 'same-snapshot',
        snapshotAsOf: nowIso(),
        promptVersion: MARGIN_REVIEW_PROMPT_VERSION,
        syncedAt: nowIso()
      },
      revision: 8,
      migrationStatus: 'not-required'
    });
    const fingerprint = vi.fn().mockResolvedValue('same-snapshot');
    const fetchNews = vi.fn();
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: message => message,
      fingerprint,
      loadDigest,
      fetchNews,
      generateAnalysis: vi.fn(),
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL' });

    expect(fetchNews).not.toHaveBeenCalled();
    expect(recorder.getState()).toMatchObject({
      analysis: 'Saved analysis with an undated citation [N1]',
      stale: true,
      reviewStatus: 'previous',
      staleReasons: expect.arrayContaining(['metadata-missing', 'news-old'])
    });
    runtime.dispose();
  });

  it('regenerates a saved review when its prompt version is obsolete', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const loadDigest = vi.fn().mockResolvedValue({
      digest: {
        key: 'position:AAPL', title: 'AAPL · Position Review', scope: 'position', ticker: 'AAPL',
        analysis: 'Old generic analysis', articles: [], coverage: [],
        snapshotFingerprint: 'old-fingerprint', snapshotAsOf: nowIso(),
        promptVersion: MARGIN_REVIEW_PROMPT_VERSION - 1, syncedAt: nowIso()
      },
      revision: 9, migrationStatus: 'not-required'
    });
    const generateAnalysis = vi.fn().mockResolvedValue(JSON.stringify({ explanations: [{
      findingId: 'broker-quantity-discrepancy:AAPL',
      explanation: 'The records do not agree on the recorded quantity.',
      sourceIds: []
    }] }));
    const saveDigest = vi.fn().mockResolvedValue(10);
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true, getPortfolioState: () => snapshot, refreshIntervalMs: 60_000,
      setState: recorder.setState, translate: message => message, loadDigest, saveDigest,
      fetchNews: vi.fn().mockResolvedValue([]), generateAnalysis, now: () => now, nowIso
    });
    await runtime.handleRequest({ ticker: 'AAPL' });
    expect(generateAnalysis).toHaveBeenCalledOnce();
    expect(saveDigest).toHaveBeenCalledWith(expect.objectContaining({
      promptVersion: MARGIN_REVIEW_PROMPT_VERSION,
      analysis: expect.stringContaining('Complete broker snapshot differs from app total shares')
    }), 9);
    expect(recorder.getState()).toMatchObject({
      analysis: expect.stringContaining('Complete broker snapshot differs from app total shares'), stale: false,
      reviewStatus: 'current'
    });
    runtime.dispose();
  });

  it('does not let a slower valid request overwrite a newer invalid ticker request or spend an AI call', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    let resolveLoad!: (value: null) => void;
    const pendingLoad = new Promise<null>((resolve) => { resolveLoad = resolve; });
    const loadDigest = vi.fn(() => pendingLoad);
    const generateAnalysis = vi.fn();
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: (message) => message,
      loadDigest,
      generateAnalysis,
      now: () => now,
      nowIso
    });

    const firstRequest = runtime.handleRequest({ ticker: 'AAPL' });
    await runtime.handleRequest({ ticker: 'MISSING' });
    resolveLoad(null);
    await firstRequest;

    expect(generateAnalysis).not.toHaveBeenCalled();
    expect(recorder.getState()).toMatchObject({
      scope: 'position',
      ticker: 'MISSING',
      loading: false,
      analysis: '',
      error: expect.stringContaining('No active margin position')
    });
    runtime.dispose();
  });

  it('retries once when the portfolio changes during analysis, then leaves an explicit stale-review error', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const fingerprint = vi.fn()
      .mockResolvedValueOnce('initial')
      .mockResolvedValueOnce('cache-snapshot')
      .mockResolvedValueOnce('changed')
      .mockResolvedValueOnce('retry-initial')
      .mockResolvedValueOnce('retry-cache')
      .mockResolvedValueOnce('retry-changed');
    const validAnalysis = JSON.stringify({ explanations: [{
      findingId: 'broker-quantity-discrepancy:AAPL',
      explanation: 'The records do not agree on the current quantity.',
      sourceIds: []
    }] });
    const generateAnalysis = vi.fn()
      .mockResolvedValueOnce(validAnalysis)
      .mockResolvedValueOnce(validAnalysis);
    const saveDigest = vi.fn().mockResolvedValue(1);
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: (message) => message,
      fingerprint,
      loadDigest: vi.fn().mockResolvedValue(null),
      saveDigest,
      fetchNews: vi.fn().mockResolvedValue([]),
      generateAnalysis,
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL' });

    expect(generateAnalysis).toHaveBeenCalledTimes(2);
    expect(saveDigest).not.toHaveBeenCalled();
    expect(recorder.getState()).toMatchObject({
      ticker: 'AAPL',
      loading: false,
      analysis: '',
      articles: [],
      stale: true,
      reviewStatus: 'invalid',
      staleReasons: ['snapshot-changed'],
      error: expect.stringContaining('portfolio changed while this review was being generated')
    });
    runtime.dispose();
  });
});


describe('Margin Intelligence timeout recovery', () => {
  const now = Date.UTC(2026, 10, 11, 8, 0, 0);
  const nowIso = () => new Date(now).toISOString();

  it('keeps the last saved review visibly stale and reports a retryable refresh timeout', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const loadDigest = vi.fn().mockResolvedValue({
      digest: {
        key: 'position:AAPL',
        title: 'AAPL · Position Review',
        scope: 'position',
        ticker: 'AAPL',
        analysis: 'Previously saved analysis',
        articles: [],
        coverage: [{
          ticker: 'AAPL', status: 'loaded', fetchedAt: new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString(),
          availableArticleCount: 1, selectedArticleCount: 1
        }],
        snapshotFingerprint: 'old-fingerprint',
        snapshotAsOf: new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString(),
        promptVersion: 4,
        syncedAt: new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString()
      },
      revision: 7,
      migrationStatus: 'not-required'
    });
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: (message) => message,
      loadDigest,
      fetchNews: vi.fn().mockResolvedValue([]),
      generateAnalysis: vi.fn().mockRejectedValue(new Error('Request timed out after 40 seconds.')),
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(recorder.getState()).toMatchObject({
      ticker: 'AAPL',
      loading: false,
      analysis: 'Previously saved analysis',
      stale: true,
      reviewStatus: 'previous',
      error: 'Request timed out after 40 seconds.'
    });
    expect(recorder.getState()?.staleReasons).toContain('news-old');
    runtime.dispose();
  });
});


describe('Margin Intelligence snapshot validation and recovery', () => {
  const now = Date.UTC(2026, 10, 11, 8, 0, 0);
  const nowIso = () => new Date(now).toISOString();
  const validAnalysis = JSON.stringify({ explanations: [{
    findingId: 'broker-quantity-discrepancy:AAPL',
    explanation: 'The records do not agree on the current quantity.',
    sourceIds: []
  }] });

  it('retries a changed generation and accepts only the stable retry snapshot', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const fingerprint = vi.fn()
      .mockResolvedValueOnce('initial')
      .mockResolvedValueOnce('cache')
      .mockResolvedValueOnce('changed')
      .mockResolvedValueOnce('retry')
      .mockResolvedValueOnce('retry-cache')
      .mockResolvedValueOnce('retry')
      .mockResolvedValueOnce('retry');
    const saveDigest = vi.fn().mockResolvedValue(2);
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: message => message,
      fingerprint,
      loadDigest: vi.fn().mockResolvedValue(null),
      saveDigest,
      fetchNews: vi.fn().mockResolvedValue([]),
      generateAnalysis: vi.fn().mockResolvedValue(validAnalysis),
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(fingerprint).toHaveBeenCalledTimes(7);
    expect(saveDigest).toHaveBeenCalledOnce();
    expect(recorder.getState()).toMatchObject({
      loading: false,
      stale: false,
      reviewStatus: 'current',
      analysis: expect.stringContaining('Complete broker snapshot differs from app total shares')
    });
    runtime.dispose();
  });

  it('replaces a result saved against a changing snapshot with a non-renderable invalid marker', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const fingerprint = vi.fn()
      .mockResolvedValueOnce('initial')
      .mockResolvedValueOnce('cache')
      .mockResolvedValueOnce('changed-during-generation')
      .mockResolvedValueOnce('retry-snapshot')
      .mockResolvedValueOnce('retry-cache')
      .mockResolvedValueOnce('retry-snapshot')
      .mockResolvedValueOnce('changed-during-save');
    const saveDigest = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: message => message,
      fingerprint,
      loadDigest: vi.fn().mockResolvedValue(null),
      saveDigest,
      fetchNews: vi.fn().mockResolvedValue([]),
      generateAnalysis: vi.fn().mockResolvedValue(validAnalysis),
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(saveDigest).toHaveBeenCalledTimes(2);
    expect(saveDigest.mock.calls[0][0].analysis).toContain('Complete broker snapshot differs from app total shares');
    expect(saveDigest.mock.calls[1][0]).toMatchObject({
      key: 'position:AAPL',
      analysis: '',
      articles: [],
      coverage: [],
      validationStatus: 'invalid'
    });
    expect(saveDigest.mock.calls[1][1]).toBe(1);
    expect(recorder.getState()).toMatchObject({
      loading: false,
      analysis: '',
      articles: [],
      stale: true,
      reviewStatus: 'invalid',
      error: expect.stringContaining('portfolio changed while the review was being saved')
    });
    expect(recorder.getState()).not.toHaveProperty('syncedAt');
    expect(recorder.getState()).not.toHaveProperty('digestRevision');
    runtime.dispose();
  });

  it('restores the last saved digest with a compare-and-swap revision after a save-time mismatch', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const savedDigest = {
      key: 'position:AAPL',
      title: 'AAPL · Position Review',
      scope: 'position' as const,
      ticker: 'AAPL',
      analysis: 'Previously validated analysis',
      articles: [],
      coverage: [],
      snapshotFingerprint: 'stable',
      snapshotAsOf: nowIso(),
      promptVersion: MARGIN_REVIEW_PROMPT_VERSION,
      syncedAt: nowIso()
    };
    const fingerprint = vi.fn()
      .mockResolvedValueOnce('stable')
      .mockResolvedValueOnce('stable')
      .mockResolvedValueOnce('stable')
      .mockResolvedValueOnce('changed');
    const saveDigest = vi.fn().mockResolvedValueOnce(5).mockResolvedValueOnce(6);
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: message => message,
      fingerprint,
      loadDigest: vi.fn().mockResolvedValue({ digest: savedDigest, revision: 4, migrationStatus: 'not-required' }),
      saveDigest,
      fetchNews: vi.fn().mockResolvedValue([]),
      generateAnalysis: vi.fn().mockResolvedValue(validAnalysis),
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(saveDigest).toHaveBeenCalledTimes(2);
    expect(saveDigest.mock.calls[1][0]).toBe(savedDigest);
    expect(saveDigest.mock.calls[1][1]).toBe(5);
    expect(recorder.getState()).toMatchObject({
      analysis: 'Previously validated analysis',
      reviewStatus: 'previous',
      stale: true,
      digestRevision: 6
    });
    runtime.dispose();
  });

  it('recovers to a current assessment after an invalid snapshot result', async () => {
    const recorder = createStateRecorder();
    const snapshot = createSnapshot();
    const fingerprint = vi.fn()
      .mockResolvedValueOnce('initial')
      .mockResolvedValueOnce('cache')
      .mockResolvedValueOnce('changed')
      .mockResolvedValueOnce('retry')
      .mockResolvedValueOnce('retry-cache')
      .mockResolvedValueOnce('retry-changed');
    const saveDigest = vi.fn().mockResolvedValue(3);
    const runtime = createMarginIntelligenceRuntime({
      canViewMarginDesk: () => true,
      getPortfolioState: () => snapshot,
      refreshIntervalMs: 60_000,
      setState: recorder.setState,
      translate: message => message,
      fingerprint,
      loadDigest: vi.fn().mockResolvedValue(null),
      saveDigest,
      fetchNews: vi.fn().mockResolvedValue([]),
      generateAnalysis: vi.fn().mockResolvedValue(validAnalysis),
      now: () => now,
      nowIso
    });

    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });
    expect(recorder.getState()).toMatchObject({ reviewStatus: 'invalid', analysis: '' });

    fingerprint.mockResolvedValue('stable');
    await runtime.handleRequest({ ticker: 'AAPL', refresh: true });

    expect(recorder.getState()).toMatchObject({
      reviewStatus: 'current',
      stale: false,
      loading: false,
      analysis: expect.stringContaining('Complete broker snapshot differs from app total shares')
    });
    runtime.dispose();
  });
});
