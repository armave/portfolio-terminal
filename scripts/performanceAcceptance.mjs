export function resolvePerformanceAcceptancePolicy(environment = process.env) {
  const requireDefendedBaseline =
    environment.PERFORMANCE_REQUIRE_DEFENDED_BASELINE === '1';
  return {
    requireDefendedBaseline,
    minimumSamplesPerViewport: requireDefendedBaseline ? 10 : null,
    maximumAuthShellP95Ms: requireDefendedBaseline ? 2000 : null,
    maximumFirstContentfulPaintP95Ms: requireDefendedBaseline ? 1200 : null
  };
}

export function validatePerformanceAcceptanceReport(report, policy = resolvePerformanceAcceptancePolicy()) {
  if (!policy.requireDefendedBaseline) return { accepted: true, failures: [] };

  const failures = [];
  for (const viewportName of ['desktop', 'mobile']) {
    const samples = report.viewports?.[viewportName];
    if (!Array.isArray(samples) || samples.length < policy.minimumSamplesPerViewport) {
      failures.push(`${viewportName} needs ${policy.minimumSamplesPerViewport} samples`);
    }
    const statistics = report.statistics?.[viewportName];
    const authP95 = statistics?.authShellReadyMs?.p95;
    const fcpP95 = statistics?.firstContentfulPaintMs?.p95;
    if (typeof authP95 === 'number' && authP95 > policy.maximumAuthShellP95Ms) {
      failures.push(`${viewportName} auth-shell p95 ${authP95}ms exceeds ${policy.maximumAuthShellP95Ms}ms`);
    }
    if (typeof fcpP95 === 'number' && fcpP95 > policy.maximumFirstContentfulPaintP95Ms) {
      failures.push(`${viewportName} FCP p95 ${fcpP95}ms exceeds ${policy.maximumFirstContentfulPaintP95Ms}ms`);
    }
  }
  return { accepted: failures.length === 0, failures };
}
