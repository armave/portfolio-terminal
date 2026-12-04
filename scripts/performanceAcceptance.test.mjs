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
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: Array(9).fill({}), mobile: Array(10).fill({}) }
    }, policy);
    expect(result.accepted).toBe(false);
    expect(result.failures).toEqual(['desktop needs 10 samples']);
  });

  it('accepts ten samples for both viewports', () => {
    const policy = resolvePerformanceAcceptancePolicy({ PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1' });
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: Array(10).fill({}), mobile: Array(10).fill({}) }
    }, policy);
    expect(result).toEqual({ accepted: true, failures: [] });
  });

  it('rejects defended samples above the documented p95 budgets', () => {
    const policy = resolvePerformanceAcceptancePolicy({ PERFORMANCE_REQUIRE_DEFENDED_BASELINE: '1' });
    const samples = Array(10).fill({});
    const result = validatePerformanceAcceptanceReport({
      viewports: { desktop: samples, mobile: samples },
      statistics: {
        desktop: { authShellReadyMs: { p95: 2200 }, firstContentfulPaintMs: { p95: 1300 } },
        mobile: { authShellReadyMs: { p95: 1800 }, firstContentfulPaintMs: { p95: 900 } }
      }
    }, policy);
    expect(result.accepted).toBe(false);
    expect(result.failures).toEqual([
      'desktop auth-shell p95 2200ms exceeds 2000ms',
      'desktop FCP p95 1300ms exceeds 1200ms'
    ]);
  });
});
