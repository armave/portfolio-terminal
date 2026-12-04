import { describe, expect, it } from 'vitest';
import { resolvePerformanceAcceptancePolicy, validatePerformanceAcceptanceReport } from './performanceAcceptance.mjs';

describe('performance acceptance policy', () => {
  it('keeps routine baseline runs informational', () => {
    expect(resolvePerformanceAcceptancePolicy({})).toEqual({
      requireDefendedBaseline: false,
      minimumSamplesPerViewport: null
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
});
