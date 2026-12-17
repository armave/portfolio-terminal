import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUTCOMES = new Set(['success', 'failure', 'cancelled', 'skipped', 'not-run', 'unknown']);
const CATEGORIES = new Set([
  'test', 'build', 'browser', 'coverage', 'security',
  'infrastructure', 'release', 'deployment', 'unknown'
]);

const CATEGORY_GUIDANCE = {
  test: 'Treat this as a deterministic code or test regression. Inspect the first failing assertion and its fixture, correct the source cause, and rerun the full required suite. Do not rerun solely to obtain a green result.',
  build: 'Inspect compiler, bundler, and build logs against this exact commit. Fix source/configuration failures; retry only when logs establish a transient runner or dependency-download problem.',
  browser: 'Use the attached screenshot and Playwright trace to distinguish an application assertion/runtime error from browser provisioning or runner failure. Retry only when the first-attempt logs establish a transient infrastructure cause.',
  coverage: 'Treat a missing module, malformed report, or coverage-floor breach as a blocking validation result. Repair tests or production behavior; never lower coverage floors to clear the gate.',
  security: 'Review the redacted finding or scanner output. A real secret, CodeQL, dependency, or workflow finding must be fixed; do not use a rerun or broad suppression to clear it.',
  infrastructure: 'Inspect the first failing setup, network, cache, runner, or artifact step. Retry only when the logs identify a transient infrastructure failure; preserve the original run and its diagnostics.',
  release: 'Treat missing, stale, mismatched, or unavailable release artifacts as BLOCKED. Verify that the production artifact provenance is bound to the exact candidate SHA; never substitute a build from another commit.',
  deployment: 'Check the exact candidate SHA, deployment output, and post-deploy version/health response. Retry only for a confirmed transient platform failure, and do not retry through a version mismatch or partial rollout.',
  unknown: 'Inspect the first failed step in the raw run logs and classify its root cause before retrying. A successful rerun does not explain or invalidate an unexplained first failure.'
};

function oneLine(value, limit = 220) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .split('')
    .map((character) => character.charCodeAt(0) < 0x20 ? ' ' : character)
    .join('')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .trim()
    .slice(0, limit);
}

function safeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2_048) return null;
  try {
    const url = new URL(value);
    const sensitiveParameter = /token|secret|password|api[_-]?key|sid|authorization|credential/i;
    const hasSensitiveQuery = [...url.searchParams.keys()].some(key => sensitiveParameter.test(key));
    const hasSensitiveFragment = [...new URLSearchParams(url.hash.slice(1)).keys()]
      .some(key => sensitiveParameter.test(key));
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password &&
      !hasSensitiveQuery && !hasSensitiveFragment
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}
function stageOutcome(value) {
  const normalized = String(value ?? 'unknown').toLowerCase();
  return OUTCOMES.has(normalized) ? normalized : 'unknown';
}

function stageCategory(value) {
  const normalized = String(value ?? 'unknown').toLowerCase();
  return CATEGORIES.has(normalized) ? normalized : 'unknown';
}

/**
 * Render a failure report from explicit GitHub step outcomes.
 * Skipped/not-run steps are never labelled as failed or passed.
 */
export function renderCiFailureSummary(report = {}) {
  const stages = Array.isArray(report.stages)
    ? report.stages.filter(stage => stage && typeof stage === 'object').map(stage => ({
      name: oneLine(stage.name || 'Unnamed stage', 120),
      outcome: stageOutcome(stage.outcome),
      category: stageCategory(stage.category)
    }))
    : [];
  const failedStages = stages.filter(stage => stage.outcome === 'failure' || stage.outcome === 'cancelled');
  const pendingStages = stages.filter(stage => stage.outcome === 'skipped' || stage.outcome === 'not-run');
  const status = oneLine(report.status || (failedStages.length ? 'failure' : 'unknown'), 40);
  const runUrl = safeHttpsUrl(report.runUrl);
  const artifacts = Array.isArray(report.artifacts)
    ? report.artifacts.map(item => ({
      label: oneLine(item?.label || 'CI artifact', 100),
      url: safeHttpsUrl(item?.url)
    })).filter(item => item.url)
    : [];

  const lines = [
    '## CI failure diagnostics',
    '',
    '- **Workflow:** ' + oneLine(report.workflow || 'Unknown workflow'),
    '- **Job:** ' + oneLine(report.job || 'Unknown job'),
    '- **Result:** ' + status,
    '- **Candidate:** ' + oneLine(report.sha || 'unknown', 64),
    '- **Event/ref:** ' + oneLine(report.event || 'unknown') + ' / ' + oneLine(report.ref || 'unknown')
  ];
  if (runUrl) lines.push('- **Run logs:** [open this exact workflow run](' + runUrl + ')');

  lines.push('', '### Stage triage', '');
  if (failedStages.length) {
    lines.push('| Stage | Outcome | Classification | Next action |', '|---|---|---|---|');
    for (const stage of failedStages) {
      lines.push('| ' + stage.name + ' | **' + stage.outcome + '** | ' +
        stage.category + ' | ' + CATEGORY_GUIDANCE[stage.category] + ' |');
    }
  } else {
    lines.push('The job failed or was cancelled, but none of the supplied step outcomes identifies a failed stage. Inspect the raw job steps and logs; do not infer that unreported stages passed.');
  }

  if (pendingStages.length) {
    lines.push('', 'The following stages did not complete and are not evidence of success:');
    for (const stage of pendingStages) lines.push('- ' + stage.name + ': ' + stage.outcome);
  }

  if (artifacts.length) {
    lines.push('', '### Diagnostic artifacts', '');
    for (const artifact of artifacts) lines.push('- [' + artifact.label + '](' + artifact.url + ')');
  } else {
    lines.push('', 'No diagnostic artifact was published for this job. Use the run logs above.');
  }

  lines.push(
    '',
    '### Retry policy',
    '',
    'Do not use a rerun to turn a deterministic test, build, coverage, audit, security, or release-evidence failure green. Retry only when the first-attempt logs specifically identify a transient runner, network, package-registry, cache, browser-installation, or artifact-service failure. Preserve and inspect the original run even when a retry succeeds.'
  );
  return lines.join('\n') + '\n';
}

function parseArray(name) {
  const value = process.env[name];
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSummary() {
  const repository = process.env.GITHUB_REPOSITORY || '';
  const server = (process.env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/$/, '');
  const runId = process.env.GITHUB_RUN_ID || '';
  const report = {
    workflow: process.env.GITHUB_WORKFLOW,
    job: process.env.CI_JOB_NAME,
    status: process.env.CI_JOB_STATUS,
    sha: process.env.GITHUB_SHA,
    event: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    runUrl: repository && runId ? server + '/' + repository + '/actions/runs/' + runId : '',
    stages: parseArray('CI_FAILURE_STAGES'),
    artifacts: parseArray('CI_FAILURE_ARTIFACTS')
  };
  const markdown = renderCiFailureSummary(report);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) appendFileSync(summaryPath, markdown);
  else process.stdout.write(markdown);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    writeSummary();
  } catch (error) {
    // A diagnostic helper must never replace the original CI failure.
    process.stderr.write('Could not publish the structured CI failure summary: ' +
      (error instanceof Error ? error.message : 'unknown error') + '\n');
  }
}
