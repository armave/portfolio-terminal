import { describe, expect, it } from 'vitest';
import { resolvePerformanceAcceptancePolicy, validatePerformanceAcceptanceReport } from './performanceAcceptance.mjs';

describe('performance acceptance policy', () => {
  it('keeps routine baseline runs informational', () => {
    expect(resolvePerformanceAcceptancePolicy({})).toEqual({
      requireDefendedBaseline: false,
      minimumSamplesPerViewport: null,
      maximumAuthShellP95Ms: null,
      maximumFirstContentfulPaintP95Ms: null
    });
  });

  it('requires ten samples per viewport for defended baseline runs', () => {
    const policy = resolvePerformanceAcceptancePolicy({ PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1' });
    const completeMobileSamples = Array(10).fill({ authShellReadyMs: 1_000, firstContentfulPaintMs: 500 });
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: Array(9).fill({}), mobile: completeMobileSamples }
    }, policy);
    expect(result.accepted).toBe(false);
    expect(result.failures).toEqual(['desktop needs 10 samples']);
  });

  it('rejects placeholder samples and missing percentile inputs', () => {
    const policy = resolvePerformanceAcceptancePolicy({ PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1' });
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: Array(10).fill({}), mobile: Array(10).fill({}) },
      statistics: {
        desktop: { authShellReadyMs: { p95: 1 }, firstContentfulPaintMs: { p95: 1 } },
        mobile: { authShellReadyMs: { p95: 1 }, firstContentfulPaintMs: { p95: 1 } }
      }
    }, policy);
    expect(result).toEqual({
      accepted: false,
      failures: [
        'desktop auth-shell metric needs 10 finite samples',
        'desktop FCP metric needs 10 finite samples',
        'mobile auth-shell metric needs 10 finite samples',
        'mobile FCP metric needs 10 finite samples'
      ]
    });
  });

  it('accepts ten complete samples for both viewports', () => {
    const policy = resolvePerformanceAcceptancePolicy({ PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1' });
    const samples = Array.from({ length: 10 }, (_, run) => ({
      run: run + 1,
      authShellReadyMs: 1_000 + run,
      firstContentfulPaintMs: 500 + run
    }));
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: samples, mobile: samples }
    }, policy);
    expect(result).toEqual({ accepted: true, failures: [] });
  });

  it('rejects defended samples above the documented p95 budgets using raw samples', () => {
    const policy = resolvePerformanceAcceptancePolicy({
      PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1',
      PERFORMANCE_MAX_AUTH_SHELL_P95_MS: '2000',
      PERFORMANCE_MAX_FCP_P95_MS: '1200'
    });
    const withinBudget = Array.from({ length: 10 }, (_, run) => ({
      run: run + 1,
      authShellReadyMs: 1_000,
      firstContentfulPaintMs: 500
    }));
    const overBudget = Array.from({ length: 10 }, (_, run) => ({
      run: run + 1,
      authShellReadyMs: 2_200,
      firstContentfulPaintMs: 1_300
    }));
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: overBudget, mobile: withinBudget },
      statistics: {
        desktop: { authShellReadyMs: { p95: 1 }, firstContentfulPaintMs: { p95: 1 } }
      }
    }, policy);
    expect(result.accepted).toBe(false);
    expect(result.failures).toEqual([
      'desktop auth-shell p95 2200ms exceeds 2000ms',
      'desktop FCP p95 1300ms exceeds 1200ms'
    ]);
  });
  it('does not invent p95 budgets before the first baseline has been reviewed', () => {
    const policy = resolvePerformanceAcceptancePolicy({ PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1' });
    const samples = Array.from({ length: 10 }, (_, run) => ({
      run: run + 1,
      authShellReadyMs: 5_000,
      firstContentfulPaintMs: 3_000
    }));
    expect(policy.maximumAuthShellP95Ms).toBeNull();
    expect(policy.maximumFirstContentfulPaintP95Ms).toBeNull();
    expect(validatePerformanceAcceptanceReport({
      viewports: { desktop: samples, mobile: samples }
    }, policy)).toEqual({ accepted: true, failures: [] });
  });

  it('rejects negative timing measurements even when the viewport has ten raw records', () => {
    const policy = resolvePerformanceAcceptancePolicy({ PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1' });
    const samples = Array.from({ length: 10 }, (_, run) => ({
      run: run + 1,
      authShellReadyMs: 1_000,
      firstContentfulPaintMs: 500
    }));
    samples[0] = { run: 1, authShellReadyMs: -1, firstContentfulPaintMs: Number.POSITIVE_INFINITY };
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: samples, mobile: samples }
    }, policy);
    expect(result.accepted).toBe(false);
    expect(result.failures).toEqual([
      'desktop auth-shell metric needs 10 finite samples',
      'desktop FCP metric needs 10 finite samples',
      'mobile auth-shell metric needs 10 finite samples',
      'mobile FCP metric needs 10 finite samples'
    ]);
  });

});
