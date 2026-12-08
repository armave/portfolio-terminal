import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readRepoFile = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

describe('change-aware CI execution', () => {
  it('keeps documentation-only changes away from application jobs but retains secret scanning', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const security = readRepoFile('.github/workflows/security.yml');
    expect(ci).toContain("needs.detect-changes.outputs.run_quality == 'true'");
    expect(ci).toContain("needs.detect-changes.outputs.run_browser == 'true'");
    expect(security).toContain('name: New-commit secret scan');
    expect(security).toContain("if: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}");
  });

  it('keeps financial regression automatically covered by the single full Vitest run', () => {
    const financial = readRepoFile('.github/workflows/financial-regression.yml');
    const local = readRepoFile('scripts/ci-local.mjs');
    expect(financial).toContain('workflow_dispatch:');
    expect(financial).not.toContain('pull_request:');
    expect(financial).not.toContain('push:');
    expect(local).toContain("npm('run', 'test:coverage')");
    expect(local).not.toContain("npm('test')");
  });

  it('does not request or consume coverage artifacts when the full Vitest run fails', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    expect(ci).toContain("if: steps.tests.outcome == 'success'");
    expect(ci).toContain("needs.quality.result == 'success'");
  });

  it('defaults change detection to full validation and preserves release deployment gates', () => {
    const classifier = readRepoFile('scripts/ci-change-classifier.mjs');
    const detector = readRepoFile('scripts/ci-change-detection.mjs');
    expect(classifier).toContain("classification: 'conservative-full'");
    expect(classifier).toContain('runBrowser: true');
    expect(detector).toContain('forceFullValidation = true');
    expect(detector).toContain('result.length !== expectedCount');
    expect(detector).toContain('/compare/');
    expect(detector).toContain('comparison.files.length >= 300');
    expect(detector).toContain('comparison.total_commits !== pushedCommits.length');
  });
});

describe('candidate-bound production release acceptance', () => {
  it('runs the blocking gate on promotion PR open, synchronize and reopen events', () => {
    const workflow = readRepoFile('.github/workflows/ci.yml');
    expect(workflow).toContain('production-release-acceptance:');
    expect(workflow).toContain("github.event.pull_request.base.ref == 'main'");
    expect(workflow).toContain('RELEASE_CANDIDATE_SHA: ${{ github.event.pull_request.head.sha }}');
    expect(workflow).toContain('RELEASE_ACCEPTANCE_PR_BODY: ${{ github.event.pull_request.body || \'\' }}');
    expect(workflow).toContain('ref: ${{ github.sha }}');
    expect(workflow).toContain('run: npm run release:acceptance');
    expect(workflow).toContain('contents: read');
    expect(workflow).not.toContain('types: [edited]');
    expect(workflow).not.toContain('pull_request_target');
    expect(workflow).not.toContain('secrets.');
  });

  it('routes failed main acceptance through the already-required quality status check', () => {
    const workflow = readRepoFile('.github/workflows/ci.yml');
    expect(workflow).toContain('    name: Static validation and unit tests\n    needs:\n      - detect-changes\n      - production-release-acceptance');
    expect(workflow).toContain('always() && (needs.detect-changes.outputs.run_quality == \'true\' || (github.event_name == \'pull_request\' && github.event.pull_request.base.ref == \'main\'))');
    expect(workflow).toContain('IS_MAIN_PROMOTION: ${{ github.event_name == \'pull_request\' && github.event.pull_request.base.ref == \'main\' }}');
    expect(workflow).toContain('ACCEPTANCE_RESULT: ${{ needs.production-release-acceptance.result }}');
    expect(workflow).toContain('Production release acceptance must pass before main promotion CI can pass.');
    expect(workflow).toContain('exit 1');
  });

  it('revalidates description edits in an isolated read-only workflow', () => {
    const editedWorkflow = readRepoFile('.github/workflows/production-release-acceptance-edited.yml');
    expect(editedWorkflow).toContain('types: [edited]');
    expect(editedWorkflow).toContain("github.event.pull_request.base.ref == 'main'");
    expect(editedWorkflow).toContain('RELEASE_CANDIDATE_SHA: ${{ github.event.pull_request.head.sha }}');
    expect(editedWorkflow).toContain('RELEASE_ACCEPTANCE_PR_BODY: ${{ github.event.pull_request.body || \'\' }}');
    expect(editedWorkflow).toContain('run: npm run release:acceptance');
    expect(editedWorkflow).toContain('cancel-in-progress: true');
    expect(editedWorkflow).toContain('contents: read');
    expect(editedWorkflow).not.toContain('pull_request_target');
    expect(editedWorkflow).not.toContain('secrets.');
  });

  it('requires the release acceptance check on main but not on development PRs', () => {
    const mainRules = JSON.parse(readRepoFile('docs/ci/github-rulesets/main-protection.json'));
    const devRules = JSON.parse(readRepoFile('docs/ci/github-rulesets/dev-protection.json'));
    const mainChecks = mainRules.rules.find(rule => rule.type === 'required_status_checks')
      .parameters.required_status_checks.map(check => check.context);
    const devChecks = devRules.rules.find(rule => rule.type === 'required_status_checks')
      .parameters.required_status_checks.map(check => check.context);
    expect(mainChecks).toContain('Production release acceptance');
    expect(devChecks).not.toContain('Production release acceptance');
  });
});

describe('production deployment security gates', () => {
  it('accepts only a successful security workflow run for the exact main push commit', () => {
    const script = readRepoFile('.github/scripts/require-main-push-security-success.sh');
    expect(script).toContain('.head_sha == $sha');
    expect(script).toContain('.head_branch == "main"');
    expect(script).toContain('.head_repository.full_name == $repository');
    expect(script).toContain('.event == "push"');
    expect(script).toContain('.conclusion');
    expect(script).toContain('"success"');
    expect(script).toContain('within 15 minutes');
  });

  it('stages the exact validated Pages artifact before the separate deployment job', () => {
    const workflow = readRepoFile('.github/workflows/ci.yml');
    const stageStart = workflow.indexOf('  pages-stage:');
    const deployStart = workflow.indexOf('  pages-deploy:');
    expect(stageStart).toBeGreaterThan(-1);
    expect(deployStart).toBeGreaterThan(stageStart);

    const stage = workflow.slice(stageStart, deployStart);
    const checkout = stage.indexOf('name: Check out exact source commit for release gates');
    const download = stage.indexOf('Download the production build artifact from this exact CI run');
    const gate = stage.indexOf('Require successful security validation for this exact main commit');
    const upload = stage.indexOf('Upload the validated Pages artifact for this workflow run');
    expect(checkout).toBeGreaterThan(-1);
    expect(checkout).toBeLessThan(download);
    expect(download).toBeLessThan(gate);
    expect(gate).toBeLessThan(upload);
    expect(stage).toContain('ref: ${{ github.sha }}');
    expect(stage).toContain('bash .github/scripts/require-main-push-security-success.sh');
    expect(stage).toContain('uses: actions/upload-pages-artifact@fc324d3547104276b827a68afc52ff2a11cc49c9');
    expect(stage).toContain('path: dist/');
    expect(stage).not.toContain('name: github-pages-');

    const deploy = workflow.slice(deployStart);
    expect(deploy.replace(/\r\n/g, '\n')).toContain('needs:\n      - pages-stage');
    expect(deploy).toContain('uses: actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346');
    expect(deploy).not.toContain('artifact_name:');
  });

  it('keeps Worker deployment behind the same-commit security gate', () => {
    const worker = readRepoFile('.github/workflows/deploy-worker.yml');
    const workerGate = worker.indexOf('Require successful security validation for this exact main commit');
    const workerDeploy = worker.indexOf('Deploy Worker with pinned Wrangler');
    expect(workerGate).toBeGreaterThan(-1);
    expect(workerGate).toBeLessThan(workerDeploy);
    expect(worker).toContain('bash .github/scripts/require-main-push-security-success.sh');
    expect(worker).toContain('actions: read');
  });
});
