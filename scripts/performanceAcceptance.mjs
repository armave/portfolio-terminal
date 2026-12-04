export function resolvePerformanceAcceptancePolicy(environment = process.env) {
  const requireDefendedBaseline =
    environment.PERFORMANCE_REQUIRE_DEFENDED_BASELINE === '1';
  return {
    requireDefendedBaseline,
    minimumSamplesPerViewport: requireDefendedBaseline ? 10 : null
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
  }
  return { accepted: failures.length === 0, failures };
}
