import { appendFileSync, readFileSync } from 'node:fs';
import { classifyChangedFiles } from './ci-change-classifier.mjs';
import { detectChangedFiles } from './ci-change-detection-core.mjs';

const eventName = process.env.GITHUB_EVENT_NAME || '';
const eventPath = process.env.GITHUB_EVENT_PATH;
const repository = process.env.GITHUB_REPOSITORY;
const apiUrl = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const token = process.env.GITHUB_TOKEN;
const outputPath = process.env.GITHUB_OUTPUT;
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (!eventPath || !outputPath || !repository) {
  throw new Error('GitHub Actions event, repository, and output context are required.');
}
const event = JSON.parse(readFileSync(eventPath, 'utf8'));
const detection = await detectChangedFiles({
  eventName,
  event,
  repository,
  apiUrl,
  token
});

const result = classifyChangedFiles(detection.files, {
  forceFullValidation: detection.forceFullValidation
});
if (detection.forceFullValidation) result.reason = detection.reason || result.reason;

const outputs = {
  classification: result.classification,
  reason: result.reason.replace(/[\r\n]/g, ' '),
  changed_file_count: String(result.changedFileCount),
  run_quality: String(result.runQuality),
  run_browser: String(result.runBrowser),
  run_visual_diff: String(result.runVisualDiff),
  run_codeql: String(result.runCodeql),
  run_workflow_security: String(result.runWorkflowSecurity)
};
appendFileSync(outputPath, Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join('\n') + '\n');

const summary = [
  '## CI change classification', '',
  '| Field | Value |', '|---|---|',
  `| Classification | ${outputs.classification} |`,
  `| Changed files | ${outputs.changed_file_count} |`,
  `| Reason | ${outputs.reason} |`,
  `| Quality and full Vitest suite | ${outputs.run_quality} |`,
  `| Production build and browser journeys | ${outputs.run_browser} |`,
  `| Before/after visual diff capture | ${outputs.run_visual_diff} |`,
  `| CodeQL | ${outputs.run_codeql} |`,
  `| Workflow lint and zizmor | ${outputs.run_workflow_security} |`,
  '| New-commit secret scan | always on PR/push |'
].join('\n') + '\n';
if (summaryPath) appendFileSync(summaryPath, summary);
console.log(summary);
