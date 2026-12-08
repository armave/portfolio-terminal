const METRICS = ['lines', 'statements', 'functions', 'branches'];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePath(value) {
  return value.split('\\\\').join('/');
}

function isPercentage(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function hasValidPolicyMetadata(policy) {
  const baseline = policy.baseline;
  const metricListMatches = Array.isArray(policy.metrics) &&
    policy.metrics.length === METRICS.length &&
    METRICS.every((metric, index) => policy.metrics[index] === metric);
  return isRecord(baseline) &&
    typeof baseline.commit === 'string' &&
    /^[a-f0-9]{40}$/.test(baseline.commit) &&
    Number.isInteger(baseline.workflowRunId) &&
    baseline.workflowRunId > 0 &&
    typeof baseline.capturedAt === 'string' &&
    Number.isFinite(Date.parse(baseline.capturedAt)) &&
    metricListMatches;
}

export function evaluateModuleCoverage(summary, policy) {
  const failures = [];
  const rows = [];

  if (!isRecord(summary)) {
    return { ok: false, rows, failures: ['Coverage summary must be a JSON object.'] };
  }
  if (!isRecord(policy) || policy.schemaVersion !== 1 || !isRecord(policy.modules) ||
      Object.keys(policy.modules).length === 0 || !hasValidPolicyMetadata(policy)) {
    return { ok: false, rows, failures: ['Module coverage policy is missing or has an unsupported schema.'] };
  }

  for (const [modulePath, gate] of Object.entries(policy.modules)) {
    if (!isRecord(gate) || !isRecord(gate.baseline) || !isRecord(gate.minimum)) {
      failures.push('Module coverage policy is invalid for ' + modulePath + '.');
      continue;
    }

    const matchingPaths = Object.keys(summary).filter((reportedPath) => {
      if (reportedPath === 'total' || typeof reportedPath !== 'string') return false;
      const normalized = normalizePath(reportedPath);
      return normalized === modulePath || normalized.endsWith('/' + modulePath);
    });

    if (matchingPaths.length === 0) {
      failures.push('Coverage report is missing configured module ' + modulePath + '.');
      rows.push({ modulePath, metrics: null });
      continue;
    }
    if (matchingPaths.length > 1) {
      failures.push('Coverage report contains ambiguous duplicate entries for ' + modulePath + '.');
      rows.push({ modulePath, metrics: null });
      continue;
    }

    const entry = summary[matchingPaths[0]];
    const metrics = {};
    for (const metric of METRICS) {
      const baseline = gate.baseline[metric];
      const minimum = gate.minimum[metric];
      if (!isPercentage(baseline) || !isPercentage(minimum) || minimum > baseline) {
        failures.push('Module coverage policy has an invalid ' + metric + ' baseline or minimum for ' + modulePath + '.');
        metrics[metric] = { measured: null, baseline, minimum };
        continue;
      }

      const measured = entry?.[metric]?.pct;
      metrics[metric] = { measured: isPercentage(measured) ? measured : null, baseline, minimum };
      if (!isPercentage(measured)) {
        failures.push('Coverage report is missing a valid ' + metric + ' percentage for ' + modulePath + '.');
      } else if (measured < minimum) {
        failures.push(
          modulePath + ' ' + metric + ' coverage ' + measured.toFixed(2) +
          '% is below its ' + minimum.toFixed(2) + '% minimum.'
        );
      }
    }
    rows.push({ modulePath, metrics });
  }

  return { ok: failures.length === 0, rows, failures };
}

export function formatModuleCoverageMarkdown(result, policy) {
  const lines = [
    '## Per-module financial and store coverage',
    '',
    'Baseline commit: `' + policy.baseline.commit + '` · CI run: [' + policy.baseline.workflowRunId +
      '](https://github.com/armave/portfolio-terminal/actions/runs/' + policy.baseline.workflowRunId + ')',
    '',
    '| Module | Lines current / minimum | Statements current / minimum | Functions current / minimum | Branches current / minimum |',
    '|---|---:|---:|---:|---:|'
  ];

  for (const row of result.rows) {
    const cells = METRICS.map((metric) => {
      const value = row.metrics?.[metric];
      if (!value) return 'missing';
      const measured = value.measured === null ? 'missing' : value.measured.toFixed(2) + '%';
      return measured + ' / ' + value.minimum + '%';
    });
    lines.push('| `' + row.modulePath + '` | ' + cells.join(' | ') + ' |');
  }

  lines.push('', result.ok ? 'All configured module coverage minimums passed.' : '**Module coverage gate failed.**', '');
  if (result.failures.length > 0) {
    lines.push('**Blocking findings**', '', ...result.failures.map((failure) => '- ' + failure), '');
  }
  lines.push('Coverage is a regression guard, not proof of financial correctness or live broker behavior.', '');
  return lines.join('\n');
}
