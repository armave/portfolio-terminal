import { describe, expect, it } from 'vitest';
import { renderCiFailureSummary } from './ci-failure-summary.mjs';

const baseReport = {
  workflow: 'Pull Request CI',
  job: 'Static validation and unit tests',
  status: 'failure',
  sha: 'a'.repeat(40),
  event: 'pull_request',
  ref: 'refs/pull/123/merge',
  runUrl: 'https://github.com/armave/portfolio-terminal/actions/runs/123',
  stages: []
};

describe('CI failure summary', () => {
  it('classifies deterministic test failures without recommending a retry to clear them', () => {
    const summary = renderCiFailureSummary({
      ...baseReport,
      stages: [
        { name: 'Vitest unit and financial regression suite', outcome: 'failure', category: 'test' },
        { name: 'Production dependency audit', outcome: 'skipped', category: 'security' }
      ]
    });

    expect(summary).toContain('Vitest unit and financial regression suite');
    expect(summary).toContain('deterministic code or test regression');
    expect(summary).toContain('Do not rerun solely to obtain a green result.');
    expect(summary).toContain('not evidence of success');
    expect(summary).not.toContain('Retry the failing test');
  });

  it('allows a retry only when a setup failure is proven transient', () => {
    const summary = renderCiFailureSummary({
      ...baseReport,
      job: 'Production browser smoke',
      stages: [{ name: 'Install Chromium', outcome: 'failure', category: 'infrastructure' }]
    });

    expect(summary).toContain('transient infrastructure failure');
    expect(summary).toContain('browser-installation');
    expect(summary).toContain('Preserve and inspect the original run');
  });

  it('classifies failed exact-candidate artifact validation separately from test and infrastructure failures', () => {
    const summary = renderCiFailureSummary({
      ...baseReport,
      job: 'Production artifact provenance',
      stages: [{ name: 'Build provenance validation', outcome: 'failure', category: 'release' }]
    });

    expect(summary).toContain('BLOCKED');
    expect(summary).toContain('production artifact provenance is bound to the exact candidate SHA');
  });

  it('links only safe HTTPS run and artifact URLs', () => {
    const summary = renderCiFailureSummary({
      ...baseReport,
      runUrl: 'javascript:alert(1)',
      stages: [{ name: 'Coverage thresholds', outcome: 'failure', category: 'coverage' }],
      artifacts: [
        { label: 'V8 coverage report', url: 'https://github.com/armave/portfolio-terminal/actions/runs/123/artifacts/456' },
        { label: 'unsafe artifact', url: 'https://user:password@example.com/private' },
        { label: 'credential query artifact', url: 'https://example.com/artifact?access_token=secret' },
        { label: '[unsafe label](https://example.com)', url: 'https://github.com/armave/portfolio-terminal/actions/runs/123/artifacts/789' }
      ]
    });

    expect(summary).toContain('[V8 coverage report](https://github.com/armave/portfolio-terminal/actions/runs/123/artifacts/456)');
    expect(summary).not.toContain('javascript:alert');
    expect(summary).not.toContain('unsafe artifact');
    expect(summary).not.toContain('credential query artifact');
    expect(summary).toContain('\\[unsafe label\\]\\(https://example.com\\)');
  });

  it('escapes backslashes before Markdown punctuation so escaped text cannot reopen formatting', () => {
    const hostile = 'Injected \\[link](https://example.com)';
    const summary = renderCiFailureSummary({
      ...baseReport,
      job: hostile,
      stages: [{ name: hostile, outcome: 'failure', category: 'unknown' }]
    });

    const escaped = 'Injected ' + '\\'.repeat(3) + '[link' + '\\]' + '\\(https://example.com\\)';
    expect(summary).toContain(escaped);
  });
  it('does not report skipped or missing stages as failures or passes', () => {
    const summary = renderCiFailureSummary({
      ...baseReport,
      stages: [
        { name: 'Build', outcome: 'success', category: 'build' },
        { name: 'Browser test', outcome: 'skipped', category: 'browser' },
        { name: 'CodeQL', outcome: 'not-run', category: 'security' }
      ]
    });

    expect(summary).toContain('none of the supplied step outcomes identifies a failed stage');
    expect(summary).toContain('Browser test: skipped');
    expect(summary).toContain('CodeQL: not-run');
    expect(summary).not.toContain('| Build | **success**');
  });

  it('escapes workflow-controlled Markdown and reports unknown stages conservatively', () => {
    const summary = renderCiFailureSummary({
      ...baseReport,
      job: 'Unknown | job',
      stages: [{ name: 'Unknown | step', outcome: 'failure', category: 'unexpected' }]
    });

    expect(summary).toContain('Unknown \\| job');
    expect(summary).toContain('Unknown \\| step');
    expect(summary).toContain('classify its root cause before retrying');
  });
});
