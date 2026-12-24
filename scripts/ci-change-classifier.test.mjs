import { describe, expect, it } from 'vitest';
import { classifyChangedFiles } from './ci-change-classifier.mjs';
import { detectChangedFiles } from './ci-change-detection-core.mjs';

const EXPECTED_FULL_VALIDATION = {
  classification: 'conservative-full',
  runQuality: true,
  runBrowser: true,
  runCodeql: true,
  runWorkflowSecurity: true,
  runVisualDiff: true
};

function expectFullValidation(detection) {
  expect(detection.forceFullValidation).toBe(true);
  expect(classifyChangedFiles(detection.files, {
    forceFullValidation: detection.forceFullValidation
  })).toMatchObject(EXPECTED_FULL_VALIDATION);
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function queuedFetch(responses) {
  const requests = [];
  return {
    requests,
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      const response = responses.shift();
      if (!response) throw new Error('Unexpected fetch request.');
      return response;
    }
  };
}

function pullRequestEvent(changedFiles) {
  return { pull_request: { number: 42, changed_files: changedFiles } };
}

function pushEvent(commits = [{}]) {
  return {
    before: 'a'.repeat(40),
    after: 'b'.repeat(40),
    commits
  };
}

describe('CI changed-file classification', () => {
  it('skips application checks only when every changed file is documentation', () => {
    expect(classifyChangedFiles([
      'README.md', 'docs/README.md', 'docs/reliability-release-gates.md'
    ])).toMatchObject({
      classification: 'documentation-only', runQuality: false, runBrowser: false,
      runCodeql: false, runWorkflowSecurity: false, runVisualDiff: false
    });
  });

  it('does not skip required application checks for documentation mixed with application changes', () => {
    expect(classifyChangedFiles([
      'docs/reliability-release-gates.md', 'src/domain/portfolioTransactions.ts'
    ])).toMatchObject({
      classification: 'application', runQuality: true, runBrowser: true,
      runCodeql: true, runWorkflowSecurity: false
    });
  });

  it('runs CodeQL for root-level Worker and authentication test files', () => {
    expect(classifyChangedFiles(['worker.test.js'])).toMatchObject({
      classification: 'application', runQuality: true, runBrowser: true,
      runCodeql: true
    });
  });

  it.each(['worker.js', 'state-store.js'])('runs full application validation and CodeQL for Worker-only change %s', (path) => {
    expect(classifyChangedFiles([path])).toMatchObject({
      classification: 'application',
      runQuality: true,
      runBrowser: true,
      runCodeql: true,
      runWorkflowSecurity: false
    });
  });

  it('runs full application validation for Worker TypeScript and PostCSS build configuration', () => {
    expect(classifyChangedFiles([
      'tsconfig.worker.json',
      'worker-env.d.ts',
      'postcss.config.js'
    ])).toMatchObject({
      classification: 'application',
      runQuality: true,
      runBrowser: true,
      runCodeql: true,
      runWorkflowSecurity: false
    });
  });

  it('runs full application validation and CodeQL for financial-domain changes', () => {
    expect(classifyChangedFiles([
      'src/domain/portfolioTransactions.ts', 'src/domain/portfolioTransactions.test.ts'
    ])).toMatchObject({
      classification: 'application', runQuality: true, runBrowser: true,
      runCodeql: true, runWorkflowSecurity: false
    });
  });

  it.each(['package.json', 'package-lock.json', '.nvmrc', '.npmrc', '.github/dependabot.yml'])(
    'runs browser validation and dependency audits for dependency change %s',
    (path) => {
      expect(classifyChangedFiles([path])).toMatchObject({
        classification: 'dependencies',
        runQuality: true,
        runBrowser: true,
        runCodeql: false,
        runWorkflowSecurity: false
      });
    }
  );

  it('runs workflow validation and unit tests without rebuilding for workflow-only changes', () => {
    expect(classifyChangedFiles([
      '.github/workflows/financial-regression.yml', 'docs/reliability-release-gates.md'
    ])).toMatchObject({
      classification: 'workflow-only', runQuality: true, runBrowser: false,
      runCodeql: false, runWorkflowSecurity: true
    });
  });

  it('runs the browser journey when the reusable operations workflow changes', () => {
    expect(classifyChangedFiles(['.github/workflows/operations-browser.yml'])).toMatchObject({
      classification: 'workflow-only', runQuality: true, runBrowser: true,
      runCodeql: false, runWorkflowSecurity: true
    });
  });

  it('classifies module coverage gate JSON as CI infrastructure', () => {
    expect(classifyChangedFiles(['docs/ci/module-coverage-gates.json'])).toMatchObject({
      classification: 'workflow-only', runQuality: true, runBrowser: false,
      runCodeql: false, runWorkflowSecurity: true
    });
  });

  it('runs the union of application and workflow gates for mixed source and workflow changes', () => {
    expect(classifyChangedFiles([
      '.github/workflows/security.yml',
      'src/store/portfolioStore.ts'
    ])).toMatchObject({
      classification: 'application',
      runQuality: true,
      runBrowser: true,
      runCodeql: true,
      runWorkflowSecurity: true
    });
  });

  it('runs production build and browser validation when the primary CI workflow changes', () => {
    expect(classifyChangedFiles(['.github/workflows/ci.yml'])).toMatchObject({
      classification: 'workflow-only',
      runQuality: true,
      runBrowser: true,
      runCodeql: false,
      runWorkflowSecurity: true
    });
  });

  it('keeps CI tooling changes under workflow lint, CodeQL and unit tests', () => {
    expect(classifyChangedFiles([
      'scripts/ci-change-detection.mjs',
      'scripts/ci-change-detection-core.mjs'
    ])).toMatchObject({
      classification: 'workflow-only',
      runQuality: true,
      runBrowser: false,
      runCodeql: true,
      runWorkflowSecurity: true
    });
  });

  it.each([
    'scripts/ci-failure-summary.mjs',
    'scripts/ci-failure-summary.test.mjs',
    'scripts/browser-failure-diagnostics.mjs',
    'scripts/browser-failure-diagnostics.test.mjs'
  ])('classifies failure-diagnostics tooling as CI infrastructure: %s', (path) => {
    expect(classifyChangedFiles([path])).toMatchObject({
      classification: 'workflow-only',
      runQuality: true,
      runBrowser: false,
      runCodeql: true,
      runWorkflowSecurity: true
    });
  });

  it('classifies the local failure-summary action as workflow infrastructure without CodeQL', () => {
    expect(classifyChangedFiles(['.github/actions/ci-failure-summary/action.yml'])).toMatchObject({
      classification: 'workflow-only',
      runQuality: true,
      runBrowser: false,
      runCodeql: false,
      runWorkflowSecurity: true
    });
  });

  it.each([
    ['.github/actions/custom-check/action.yml', false],
    ['.github/actions/custom-check/src/index.js', true],
    ['.github/actions/nested/tool/action.yml', false],
    ['.github/actions/custom-check/src/index.ts', true]
  ])('classifies reusable GitHub Action paths as workflow infrastructure: %s', (path, runCodeql) => {
    expect(classifyChangedFiles([path])).toMatchObject({
      classification: 'workflow-only',
      runQuality: true,
      runBrowser: false,
      runCodeql,
      runWorkflowSecurity: true,
      runVisualDiff: false
    });
  });

  it.each([
    'index.html', 'style.css', 'src/components/PortfolioPanel.tsx', 'src/ui/workspace.ts',
    'src/App.tsx', 'src/PwaShell.tsx', 'app.ts', 'public/icons/icon.svg'
  ])('requests before/after visual review for UI changes: %s', (path) => {
    expect(classifyChangedFiles([path]).runVisualDiff).toBe(true);
  });

  it('runs full UI and browser validation for Cash Cushion presentation/view-model extractions', () => {
    expect(classifyChangedFiles([
      'src/components/CashCushionDesk.tsx',
      'src/features/cashCushion/components/CashCushionHoldingsSummary.tsx',
      'src/features/cashCushion/presentation/cashCushionViewModels.ts',
      'src/features/cashCushion/presentation/cashCushionViewModels.test.ts'
    ])).toMatchObject({
      classification: 'application',
      runQuality: true,
      runBrowser: true,
      runCodeql: true,
      runWorkflowSecurity: false,
      runVisualDiff: true
    });
  });

  it('runs full UI validation for the Settings access-management controller extraction', () => {
    expect(classifyChangedFiles([
      'src/components/SettingsDesk.tsx',
      'src/components/useSettingsUserManagement.ts',
      'src/components/SettingsDesk.test.ts'
    ])).toMatchObject({
      classification: 'application',
      runQuality: true,
      runBrowser: true,
      runCodeql: true,
      runWorkflowSecurity: false,
      runVisualDiff: true
    });
  });

  it('does not request before/after visual review for domain-only changes', () => {
    expect(classifyChangedFiles(['src/domain/portfolioValuation.ts']).runVisualDiff).toBe(false);
  });

  it('defaults to the complete suite for unrecognized paths, including unknown directories', () => {
    expect(classifyChangedFiles(['.editorconfig'])).toMatchObject(EXPECTED_FULL_VALIDATION);
    expect(classifyChangedFiles(['config/new-feature-flags.yaml'])).toMatchObject(EXPECTED_FULL_VALIDATION);
  });

  it('defaults to full validation when an unknown path accompanies an otherwise recognized change', () => {
    expect(classifyChangedFiles([
      'src/domain/portfolioTransactions.ts',
      'config/new-feature-flags.yaml'
    ])).toMatchObject(EXPECTED_FULL_VALIDATION);
  });

  it('defaults to the complete suite when metadata is missing or uncertain', () => {
    expect(classifyChangedFiles([])).toMatchObject(EXPECTED_FULL_VALIDATION);
    expect(classifyChangedFiles(['README.md'], { forceFullValidation: true }))
      .toMatchObject(EXPECTED_FULL_VALIDATION);
  });

  it('normalizes duplicate, relative and Windows-style paths before classifying', () => {
    expect(classifyChangedFiles([
      './src/domain/portfolio.ts',
      'src\\domain\\portfolio.ts',
      'src/domain/portfolio.ts'
    ])).toMatchObject({
      classification: 'application',
      changedFileCount: 1,
      runQuality: true,
      runBrowser: true,
      runCodeql: true
    });
  });
});

describe('CI changed-file API detection', () => {
  it('collects every page of a complete pull-request file listing', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      filename: `src/change-${index}.ts`
    }));
    const secondPage = [{ filename: 'src/change-100.ts' }];
    const { fetchImpl, requests } = queuedFetch([
      jsonResponse(firstPage),
      jsonResponse(secondPage)
    ]);

    const result = await detectChangedFiles({
      eventName: 'pull_request',
      event: pullRequestEvent(101),
      repository: 'armave/portfolio-terminal',
      apiUrl: 'https://api.github.com/',
      token: 'test-token',
      fetchImpl
    });

    expect(result).toMatchObject({
      forceFullValidation: false,
      reason: 'Complete pull request file list retrieved from GitHub'
    });
    expect(result.files).toHaveLength(101);
    expect(requests.map((request) => request.url)).toEqual([
      'https://api.github.com/repos/armave/portfolio-terminal/pulls/42/files?per_page=100&page=1',
      'https://api.github.com/repos/armave/portfolio-terminal/pulls/42/files?per_page=100&page=2'
    ]);
    expect(requests[0].options.headers.Authorization).toBe('Bearer test-token');
  });

  it('fails closed when pull-request pagination returns fewer files than GitHub reports', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      filename: `src/change-${index}.ts`
    }));
    const { fetchImpl } = queuedFetch([jsonResponse(firstPage), jsonResponse([])]);

    const result = await detectChangedFiles({
      eventName: 'pull_request',
      event: pullRequestEvent(101),
      repository: 'armave/portfolio-terminal',
      token: 'test-token',
      fetchImpl
    });

    expect(result.reason).toContain('incomplete');
    expectFullValidation(result);
  });

  it('fails closed on malformed or duplicate pull-request filenames', async () => {
    const cases = [
      [{ filename: '' }],
      [{ filename: 'src/duplicate.ts' }, { filename: 'src/duplicate.ts' }]
    ];

    for (const page of cases) {
      const { fetchImpl } = queuedFetch([jsonResponse(page)]);
      const result = await detectChangedFiles({
        eventName: 'pull_request',
        event: pullRequestEvent(page.length),
        repository: 'armave/portfolio-terminal',
        token: 'test-token',
        fetchImpl
      });
      expectFullValidation(result);
    }
  });

  it('fails closed when the pull-request files API is unavailable', async () => {
    const { fetchImpl } = queuedFetch([jsonResponse({ message: 'unavailable' }, 503)]);
    const result = await detectChangedFiles({
      eventName: 'pull_request',
      event: pullRequestEvent(1),
      repository: 'armave/portfolio-terminal',
      token: 'test-token',
      fetchImpl
    });

    expect(result.reason).toContain('HTTP 503');
    expectFullValidation(result);
  });

  it('fails closed when pull-request metadata or its API token is missing', async () => {
    const noToken = await detectChangedFiles({
      eventName: 'pull_request',
      event: pullRequestEvent(1),
      repository: 'armave/portfolio-terminal',
      fetchImpl: async () => { throw new Error('The API must not be called without a token.'); }
    });
    const noCount = await detectChangedFiles({
      eventName: 'pull_request',
      event: pullRequestEvent(undefined),
      repository: 'armave/portfolio-terminal',
      token: 'test-token',
      fetchImpl: async () => { throw new Error('The API must not be called without a file count.'); }
    });

    expectFullValidation(noToken);
    expectFullValidation(noCount);
  });

  it('uses the exact before/after SHAs to resolve push changes', async () => {
    const event = pushEvent();
    const { fetchImpl, requests } = queuedFetch([
      jsonResponse({
        total_commits: 1,
        files: [{ filename: 'worker.js' }, { filename: 'worker.test.js' }]
      })
    ]);

    const result = await detectChangedFiles({
      eventName: 'push',
      event,
      repository: 'armave/portfolio-terminal',
      token: 'test-token',
      fetchImpl
    });

    expect(result).toMatchObject({
      files: ['worker.js', 'worker.test.js'],
      forceFullValidation: false
    });
    expect(requests[0].url).toBe(
      `https://api.github.com/repos/armave/portfolio-terminal/compare/${event.before}...${event.after}`
    );
  });

  it('fails closed when push metadata is incomplete', async () => {
    const cases = [
      { ...pushEvent(), before: '0'.repeat(40) },
      { ...pushEvent(), after: '0'.repeat(40) },
      { before: 'a'.repeat(40), after: 'b'.repeat(40), commits: [] },
      { before: 'a'.repeat(40), after: 'b'.repeat(40) }
    ];

    for (const event of cases) {
      const result = await detectChangedFiles({
        eventName: 'push',
        event,
        repository: 'armave/portfolio-terminal',
        token: 'test-token',
        fetchImpl: async () => { throw new Error('The API must not be called for incomplete metadata.'); }
      });
      expectFullValidation(result);
    }
  });

  it('fails closed at the GitHub compare API 300-file response cap', async () => {
    const files = Array.from({ length: 300 }, (_, index) => ({
      filename: `src/change-${index}.ts`
    }));
    const { fetchImpl } = queuedFetch([
      jsonResponse({ total_commits: 1, files })
    ]);

    const result = await detectChangedFiles({
      eventName: 'push',
      event: pushEvent(),
      repository: 'armave/portfolio-terminal',
      token: 'test-token',
      fetchImpl
    });

    expect(result.reason).toContain('300-file limit');
    expectFullValidation(result);
  });

  it.each([
    ['commit count mismatch', { total_commits: 2, files: [{ filename: 'worker.js' }] }],
    ['empty comparison', { total_commits: 1, files: [] }],
    ['missing file array', { total_commits: 1 }],
    ['blank filename', { total_commits: 1, files: [{ filename: ' ' }] }],
    ['duplicate filename', {
      total_commits: 1,
      files: [{ filename: 'worker.js' }, { filename: 'worker.js' }]
    }]
  ])('fails closed for an incomplete push comparison: %s', async (_label, comparison) => {
    const { fetchImpl } = queuedFetch([jsonResponse(comparison)]);
    const result = await detectChangedFiles({
      eventName: 'push',
      event: pushEvent(),
      repository: 'armave/portfolio-terminal',
      token: 'test-token',
      fetchImpl
    });

    expectFullValidation(result);
  });

  it('fails closed when the push comparison API is unavailable', async () => {
    const { fetchImpl } = queuedFetch([jsonResponse({ message: 'unavailable' }, 502)]);
    const result = await detectChangedFiles({
      eventName: 'push',
      event: pushEvent(),
      repository: 'armave/portfolio-terminal',
      token: 'test-token',
      fetchImpl
    });

    expect(result.reason).toContain('HTTP 502');
    expectFullValidation(result);
  });

  it('defaults manual, scheduled and unsupported events to full validation', async () => {
    for (const eventName of ['workflow_dispatch', 'schedule', 'repository_dispatch']) {
      const result = await detectChangedFiles({
        eventName,
        event: {},
        repository: 'armave/portfolio-terminal',
        fetchImpl: async () => { throw new Error('Unsupported events must not call the API.'); }
      });
      expect(result.forceFullValidation).toBe(true);
      expect(result.reason).toContain('complete validation suite');
      expectFullValidation(result);
    }
  });
});
