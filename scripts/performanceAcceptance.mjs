import { summarizePerformanceSamples } from './browser-performance-baseline-metrics.mjs';

function summarizeNonNegativeMetric(samples, metric) {
  const validSamples = samples.filter((sample) => {
    const value = sample?.[metric];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  });
  return summarizePerformanceSamples(validSamples, metric);
}

function parseOptionalP95Budget(value, label) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new RangeError(`${label} must be a finite, non-negative millisecond value.`);
  }
  return parsed;
}

export function resolvePerformanceAcceptancePolicy(environment = process.env) {
  const requireDefendedBaseline =
    environment.PERFORMANCE_REQUIRE_DEFENDED_BASELINE === '1';
  return {
    requireDefendedBaseline,
    minimumSamplesPerViewport: requireDefendedBaseline ? 10 : null,
    maximumAuthShellP95Ms: parseOptionalP95Budget(environment.PERFORMANCE_MAX_AUTH_SHELL_P95_MS, 'PERFORMANCE_MAX_AUTH_SHELL_P95_MS'),
    maximumFirstContentfulPaintP95Ms: parseOptionalP95Budget(environment.PERFORMANCE_MAX_FCP_P95_MS, 'PERFORMANCE_MAX_FCP_P95_MS')
  };
}

export function validatePerformanceAcceptanceReport(report, policy = resolvePerformanceAcceptancePolicy()) {
  if (!policy.requireDefendedBaseline) return { accepted: true, failures: [] };

  const failures = [];
  for (const viewportName of ['desktop', 'mobile']) {
    const samples = report?.viewports?.[viewportName];
    if (!Array.isArray(samples) || samples.length < policy.minimumSamplesPerViewport) {
      failures.push(`${viewportName} needs ${policy.minimumSamplesPerViewport} samples`);
      continue;
    }

    const authShell = summarizeNonNegativeMetric(samples, 'authShellReadyMs');
    if (authShell.sampleCount < policy.minimumSamplesPerViewport || !Number.isFinite(authShell.p95)) {
      failures.push(`${viewportName} auth-shell metric needs ${policy.minimumSamplesPerViewport} finite samples`);
    } else if (policy.maximumAuthShellP95Ms !== null && authShell.p95 > policy.maximumAuthShellP95Ms) {
      failures.push(`${viewportName} auth-shell p95 ${authShell.p95}ms exceeds ${policy.maximumAuthShellP95Ms}ms`);
    }

    const firstContentfulPaint = summarizeNonNegativeMetric(samples, 'firstContentfulPaintMs');
    if (firstContentfulPaint.sampleCount < policy.minimumSamplesPerViewport || !Number.isFinite(firstContentfulPaint.p95)) {
      failures.push(`${viewportName} FCP metric needs ${policy.minimumSamplesPerViewport} finite samples`);
    } else if (policy.maximumFirstContentfulPaintP95Ms !== null && firstContentfulPaint.p95 > policy.maximumFirstContentfulPaintP95Ms) {
      failures.push(`${viewportName} FCP p95 ${firstContentfulPaint.p95}ms exceeds ${policy.maximumFirstContentfulPaintP95Ms}ms`);
    }
  }
  return { accepted: failures.length === 0, failures };
}
