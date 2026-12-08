import { appendFileSync, readFileSync } from 'node:fs';
import { evaluateModuleCoverage, formatModuleCoverageMarkdown } from './moduleCoverageGates.mjs';

const summaryPath = process.argv[2] || 'coverage/coverage-summary.json';
const policyPath = process.argv[3] || 'docs/ci/module-coverage-gates.json';

function publishSummary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
  }
}

let summary;
let policy;
try {
  summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  policy = JSON.parse(readFileSync(policyPath, 'utf8'));
} catch {
  const message = [
    '## Per-module financial and store coverage',
    '',
    '**Module coverage gate failed.**',
    '',
    'The coverage summary or committed module policy could not be read or parsed.',
    ''
  ].join('\n');
  console.error('Module coverage validation failed: coverage summary or policy could not be read or parsed.');
  publishSummary(message);
  process.exitCode = 1;
}

if (process.exitCode !== 1) {
  const result = evaluateModuleCoverage(summary, policy);
  const markdown = formatModuleCoverageMarkdown(result, policy);
  process.stdout.write(markdown + '\n');
  publishSummary(markdown);
  if (!result.ok) {
    console.error('Module coverage validation failed:\n- ' + result.failures.join('\n- '));
    process.exitCode = 1;
  }
}
