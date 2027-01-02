import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readRepoFile = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('change-aware CI execution', () => {
  it('keeps documentation-only changes away from application jobs but retains secret scanning', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const security = readRepoFile('.github/workflows/security.yml');
    expect(ci).toContain("needs.detect-changes.outputs.run_quality == 'true'");
    expect(ci).toContain("needs.detect-changes.outputs.run_browser == 'true'");
    expect(ci).toContain('name: Build production artifact for browser-impacting changes');
    expect(ci).toContain('name: Production build and artifact');
    expect(ci).toContain('name: Production browser smoke and performance execution');
    expect(ci).toContain('name: Production browser smoke and performance');
    expect(security).toContain('name: New-commit secret scan');
    expect(security).toContain("if: ${{ github.event_name == 'pull_request' || github.event_name == 'push' }}");
  });

  it('emits fail-closed required build and browser contexts for classified no-op changes', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const buildGateStart = ci.indexOf('  production-build-check:');
    const browserGateStart = ci.indexOf('  browser-smoke-check:', buildGateStart);
    const operationsStart = ci.indexOf('  operations-browser:', browserGateStart);
    const buildGate = ci.slice(buildGateStart, browserGateStart);
    const browserGate = ci.slice(browserGateStart, operationsStart);

    expect(buildGate).toContain('name: Production build and artifact');
    expect(buildGate).toContain('if: ${{ always() }}');
    expect(buildGate).toContain('CLASSIFICATION_RESULT: ${{ needs.detect-changes.result }}');
    expect(buildGate).toContain('BUILD_RESULT: ${{ needs.production-build.result }}');
    expect(buildGate).toContain('Changed-file classification succeeded and confirmed the production build is not applicable.');
    expect(buildGate).toContain('the required build context fails closed.');

    expect(browserGate).toContain('name: Production browser smoke and performance');
    expect(browserGate).toContain('if: ${{ always() }}');
    expect(browserGate).toContain('BUILD_RESULT: ${{ needs.production-build.result }}');
    expect(browserGate).toContain('BROWSER_RESULT: ${{ needs.browser-smoke.result }}');
    expect(browserGate).toContain('Changed-file classification succeeded and confirmed production browser smoke is not applicable.');
    expect(browserGate).toContain('the required browser context fails closed.');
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
    const detectionCore = readRepoFile('scripts/ci-change-detection-core.mjs');
    const ci = readRepoFile('.github/workflows/ci.yml');
    expect(classifier).toContain("classification: 'conservative-full'");
    expect(classifier).toContain('runVisualDiff: true');
    expect(classifier).toContain('runBrowser: true');
    expect(detector).toContain("import { detectChangedFiles } from './ci-change-detection-core.mjs'");
    expect(detector).toContain('forceFullValidation: detection.forceFullValidation');
    expect(detector).toContain('run_visual_diff: String(result.runVisualDiff)');
    expect(ci).toContain("run_visual_diff: ${{ steps.classify.outputs.run_visual_diff }}");
    expect(ci).toContain('RUN_VISUAL_DIFF: ${{ needs.detect-changes.outputs.run_visual_diff }}');
    expect(ci).toContain('if [[ "$GITHUB_EVENT_NAME" == "pull_request" && "$RUN_VISUAL_DIFF" == "true" && -n "$PR_BASE_SHA" ]]; then');
    expect(ci).toContain('else\n            node scripts/browser-smoke.mjs\n          fi');
    expect(ci).toContain("needs.detect-changes.outputs.run_visual_diff == 'true'");
    expect(detectionCore).toContain('result.length !== expectedCount');
    expect(detectionCore).toContain('/compare/');
    expect(detectionCore).toContain('comparison.files.length >= MAX_COMPARE_FILES');
    expect(detectionCore).toContain('MAX_COMPARE_FILES = 300');
    expect(detectionCore).toContain('comparison.total_commits !== pushedCommits.length');
    expect(detectionCore).toContain('new Set(names).size !== names.length');
  });
});

describe('automated promotion checks without manual evidence', () => {
  it('does not require a user-supplied production evidence manifest', () => {
    const workflow = readRepoFile('.github/workflows/ci.yml');
    const manifestPackage = JSON.parse(readRepoFile('package.json'));

    expect(workflow).not.toContain('production-release-acceptance');
    expect(workflow).not.toContain('release-acceptance');
    expect(manifestPackage.scripts).not.toHaveProperty('release:acceptance');
    expect(workflow).toContain('types: [opened, synchronize, reopened, ready_for_review]');
    expect(workflow).not.toContain('edited');
    expect(workflow).toContain('name: Static validation and unit tests');
    expect(workflow).toContain('run: npm run test:coverage');
    expect(workflow).toContain('name: Production build and artifact');
    expect(workflow).toContain('name: Production browser smoke and performance');
  });

  it('keeps the main promotion reference limited to automated CI and security checks', () => {
    const mainRules = JSON.parse(readRepoFile('docs/ci/github-rulesets/main-protection.json'));
    const checks = mainRules.rules.find(rule => rule.type === 'required_status_checks')
      .parameters.required_status_checks.map(check => check.context);

    expect(checks).toContain('Static validation and unit tests');
    expect(checks).toContain('Production build and artifact');
    expect(checks).toContain('Production browser smoke and performance');
    expect(checks).toContain('Coverage baseline and thresholds');
    expect(checks).not.toContain('Production release acceptance');
  });

  it('keeps both branch ruleset references PR-gated with required checks and no bypass actors', () => {
    for (const [file, branch] of [
      ['docs/ci/github-rulesets/dev-protection.json', 'refs/heads/dev'],
      ['docs/ci/github-rulesets/main-protection.json', '~DEFAULT_BRANCH']
    ]) {
      const ruleset = JSON.parse(readRepoFile(file));
      const ruleTypes = ruleset.rules.map(rule => rule.type);
      const pullRequest = ruleset.rules.find(rule => rule.type === 'pull_request');
      const requiredChecks = ruleset.rules.find(rule => rule.type === 'required_status_checks');

      expect(ruleset.conditions.ref_name.include).toEqual([branch]);
      expect(ruleset.bypass_actors).toEqual([]);
      expect(ruleTypes).toEqual(expect.arrayContaining([
        'deletion',
        'non_fast_forward',
        'pull_request',
        'required_status_checks'
      ]));
      expect(ruleTypes).not.toContain('update');
      expect(pullRequest.parameters.required_approving_review_count).toBe(0);
      expect(pullRequest.parameters.require_extra_approval_for_unattributed_changes).toBe(false);
      expect(requiredChecks.parameters.strict_required_status_checks_policy).toBe(true);
      expect(requiredChecks.parameters.required_status_checks).toHaveLength(8);
    }
  });
});

describe('required Operations Browser branch-protection context', () => {
  it('emits the fully-qualified required check for both applicable and non-applicable changes', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const operations = readRepoFile('.github/workflows/operations-browser.yml');
    const callerStart = ci.indexOf('  operations-browser:');
    const callerEnd = ci.indexOf('  coverage:', callerStart);
    const caller = ci.slice(callerStart, callerEnd);

    expect(caller).toContain('name: Operations Browser Journey');
    expect(caller).toContain('if: ${{ always() }}');
    expect(caller).toContain('run_journey: ${{ needs.detect-changes.result == \'success\'');
    expect(caller).toContain('prerequisites_valid: ${{ needs.detect-changes.result == \'success\'');
    expect(caller).toContain("needs.production-build.result == 'skipped'");
    expect(caller).toContain("needs.detect-changes.outputs.run_browser == 'false'");
    expect(operations).toContain('name: Account, Settings and guest browser journey');
    expect(operations).toContain('name: Fail closed when caller validation prerequisites are missing');
    expect(operations).toContain("if: ${{ github.event_name != 'workflow_dispatch' && !inputs.prerequisites_valid }}");
    expect(operations).toContain('name: Confirm browser journey is not applicable to this change');
    expect(operations).toContain("if: ${{ github.event_name != 'workflow_dispatch' && inputs.prerequisites_valid && !inputs.run_journey }}");
    expect(operations).toContain('No browser-impacting source or dependency changes were detected');
  });
});

describe('production deployment security gates', () => {
  it('accepts only a successful security workflow run for the exact main push commit', () => {
    const script = readRepoFile('.github/scripts/require-main-push-security-success.sh');
    expect(script).toContain('.head_sha == $sha');
    expect(script).toContain('.head_branch == "main"');
    expect(script).toContain('.head_repository.full_name == $repository');
    expect(script).toContain('.event == "push"');
    expect(script).not.toContain('workflow_dispatch');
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
    expect(stage).toContain('uses: actions/upload-pages-artifact@184611a949513b20f61dfa428290541c8711cfdf');
    expect(stage).toContain('path: dist/');
    expect(stage).not.toContain('name: github-pages-');

    const deploy = workflow.slice(deployStart);
    expect(deploy.replace(/\r\n/g, '\n')).toContain('needs:\n      - pages-stage');
    expect(deploy).toContain('uses: actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346');
    expect(deploy).not.toContain('artifact_name:');
  });

  it('keeps the production dependency audit blocking and the full tooling audit advisory outside scheduled security CI', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const worker = readRepoFile('.github/workflows/deploy-worker.yml');
    const security = readRepoFile('.github/workflows/security.yml');
    const local = readRepoFile('scripts/ci-local.mjs');

    expect(ci).toContain('name: Audit all dependencies');
    expect(ci).toContain('continue-on-error: true\n        run: npm run audit:dependencies');
    expect(ci).toContain('name: Audit production dependencies');
    expect(ci).toContain('name: Enforce dependency audit results');
    expect(ci).toContain('Advisory on PR CI');
    expect(ci).toContain('steps.enforce_dependency_audits.outcome');

    expect(worker).toContain('name: Audit all dependencies (advisory)');
    expect(worker).toContain('continue-on-error: true\n        run: npm run audit:dependencies');
    expect(worker).toContain('name: Audit production dependencies');
    expect(worker).not.toContain('continue-on-error: true\n        run: npm run audit:production');

    expect(security).toContain('scheduled-dependency-audit:');
    expect(security).toContain('name: Audit all dependencies\n        id: full_audit\n        run: npm run audit:dependencies');
    expect(security).toContain('name: Audit production dependencies\n        id: production_audit\n        run: npm run audit:production');

    expect(local).toContain("label: 'Full dependency audit (advisory)'");
    expect(local).toContain("npmAdvisory('run', 'audit:dependencies')");
    expect(local).toContain("label: 'Production dependency audit'");
  });

  it('keeps Knip focused on supported source patterns and Wrangler-derived Worker entries', () => {
    const knip = JSON.parse(readRepoFile('knip.json'));
    const wrangler = readRepoFile('wrangler.jsonc');
    expect(knip.entry).not.toContain('worker.js');
    expect(wrangler).toMatch(/"main":\s*"worker\.js"/);
    expect(knip.project).toContain('worker/**/*.js');
    expect(knip.project).not.toContain('tsconfig.worker.json');
    expect(knip.project).toContain('tenant-state-store.js');
    expect(knip.project).toContain('tenant-key-service.js');
    expect(knip.project).toContain('safeServerDiagnostics.js');
  });

  it('uses repository-pinned Knip and checks generated Wrangler bindings plus scoped security-module JS', () => {
    const manifest = JSON.parse(readRepoFile('package.json'));
    const workerConfig = JSON.parse(readRepoFile('tsconfig.worker.json'));
    const workerEnvironment = readRepoFile('worker-env.d.ts');
    const worker = readRepoFile('worker.js');
    const stateStore = readRepoFile('state-store.js');
    const tenantStore = readRepoFile('tenant-state-store.js');

    expect(manifest.scripts.knip).toBe('knip');
    expect(manifest.scripts['generate:worker-types']).toBe('wrangler types');
    expect(manifest.scripts['typecheck:worker']).toContain('tsc --noEmit -p tsconfig.worker.json');
    expect(manifest.scripts.typecheck).toContain('npm run typecheck:worker');
    expect(manifest.devDependencies.knip).toBe('6.58.0');
    expect(manifest.devDependencies.wrangler).toBe('4.177.0');
    expect(workerConfig.compilerOptions.checkJs).toBe(false);
    for (const checkedModule of ['tenant-state-store.js', 'tenant-key-service.js', 'safeServerDiagnostics.js']) {
      expect(readRepoFile(checkedModule)).toMatch(/^\/\/ @ts-check\n/);
    }
    expect(workerConfig.compilerOptions.types).toContain('./worker-configuration.d.ts');
    expect(workerEnvironment).toContain('interface Env');
    expect(worker).toContain('@type {ExportedHandler<Env>}');
    expect(stateStore).toContain('@param {DurableObjectState} ctx');
    expect(tenantStore).toContain('@param {DurableObjectState} ctx');
  });

  it('uses the official Tailwind v4 PostCSS integration instead of the custom source scanner', () => {
    const postcss = readRepoFile('postcss.config.js');
    const manifest = JSON.parse(readRepoFile('package.json'));
    const classifier = readRepoFile('scripts/ci-change-classifier.mjs');

    expect(postcss).toContain("import tailwindcss from '@tailwindcss/postcss'");
    expect(postcss).not.toContain('collectCandidates');
    expect(postcss).not.toContain('tailwindcss-v4-inline');
    expect(manifest.devDependencies['@tailwindcss/postcss']).toBe('4.3.5');
    expect(manifest.devDependencies).not.toHaveProperty('autoprefixer');
    expect(classifier).not.toContain("'tailwind.config.js'");
  });

  it('requires a push-triggered security run because manual dispatch skips new-commit Gitleaks', () => {
    const gate = readRepoFile('.github/scripts/require-main-push-security-success.sh');
    const security = readRepoFile('.github/workflows/security.yml');

    expect(gate).toContain('.event == "push"');
    expect(gate).not.toContain('workflow_dispatch');
    expect(security).toContain('name: New-commit secret scan');
    expect(security).toContain("github.event_name == 'pull_request' || github.event_name == 'push'");
  });

  it('keeps checked-in branch ruleset references aligned with required CI and security contexts', () => {
    const expectedContexts = [
      'Static validation and unit tests',
      'Production build and artifact',
      'Production browser smoke and performance',
      'Operations Browser Journey / Account, Settings and guest browser journey',
      'Workflow lint and security analysis',
      'New-commit secret scan',
      'CodeQL JavaScript and TypeScript',
      'Coverage baseline and thresholds'
    ];

    for (const [path, target] of [
      ['docs/ci/github-rulesets/main-protection.json', '~DEFAULT_BRANCH'],
      ['docs/ci/github-rulesets/dev-protection.json', 'refs/heads/dev']
    ]) {
      const ruleset = JSON.parse(readRepoFile(path));
      const requiredChecks = ruleset.rules.find(rule => rule.type === 'required_status_checks');

      expect(ruleset.enforcement).toBe('active');
      expect(ruleset.conditions.ref_name.include).toContain(target);
      expect(ruleset.rules.some(rule => rule.type === 'pull_request')).toBe(true);
      expect(ruleset.rules.some(rule => rule.type === 'non_fast_forward')).toBe(true);
      expect(ruleset.rules.some(rule => rule.type === 'update')).toBe(false);
      expect(requiredChecks.parameters.strict_required_status_checks_policy).toBe(true);
      expect(requiredChecks.parameters.required_status_checks.map(check => check.context)).toEqual(expectedContexts);
    }
  });

  it('keeps both Worker action Wrangler CLI pins aligned with the repository dependency', () => {
    const worker = readRepoFile('.github/workflows/deploy-worker.yml');
    const manifest = JSON.parse(readRepoFile('package.json'));
    const wranglerCliPins = [...worker.matchAll(/^\s*wranglerVersion:\s*'([^']+)'$/gm)].map((match) => match[1]);

    expect(wranglerCliPins).toHaveLength(2);
    expect(wranglerCliPins).toEqual([manifest.devDependencies.wrangler, manifest.devDependencies.wrangler]);
  });

  it('keeps Worker deployment behind the same-commit security gate', () => {
    const worker = readRepoFile('.github/workflows/deploy-worker.yml');
    const workerGate = worker.indexOf('Require successful security validation for this exact main commit');
    const workerDeploy = worker.indexOf('Deploy Worker with pinned Wrangler');
    expect(workerGate).toBeGreaterThan(-1);
    expect(workerGate).toBeLessThan(workerDeploy);
    expect(worker).toContain('bash .github/scripts/require-main-push-security-success.sh');
    expect(worker).toContain('scripts/worker-modules.test.mjs');
    expect(worker).toContain('actions: read');
    for (const requiredPath of ['safeServerDiagnostics.js', 'tenant-key-service.test.js', 'scripts/worker-modules.test.mjs', 'package.json', 'package-lock.json', 'worker/**']) {
      expect(worker).toContain("- '" + requiredPath + "'");
    }
  });
});

describe('actionable CI failure diagnostics', () => {
  it('publishes stage-specific summaries only after a job failure or cancellation', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const operations = readRepoFile('.github/workflows/operations-browser.yml');
    const security = readRepoFile('.github/workflows/security.yml');
    const summaryAction = readRepoFile('.github/actions/ci-failure-summary/action.yml');

    for (const workflow of [ci, operations, security]) {
      expect(workflow).toContain('if: ${{ failure() || cancelled() }}');
      expect(workflow).toContain('uses: ./.github/actions/ci-failure-summary');
      expect(workflow).not.toContain('node scripts/ci-failure-summary.mjs');
      expect(workflow).not.toContain('CI failure diagnostics (fallback)');
    }
    expect(summaryAction).toContain('node scripts/ci-failure-summary.mjs');
    expect(summaryAction).toContain('CI failure diagnostics (fallback)');
    for (const jobName of [
      'Static validation and unit tests',
      'Build production artifact for browser-impacting changes',
      'Production browser smoke and performance execution',
      'Coverage baseline and thresholds'
    ]) {
      expect(ci).toContain('job-name: ' + jobName);
    }
    for (const jobName of [
      'Workflow lint and security analysis',
      'Full-history secret audit',
      'New-commit secret scan',
      'Scheduled npm dependency audit',
      'CodeQL JavaScript and TypeScript'
    ]) {
      expect(security).toContain('job-name: ' + jobName);
    }
    expect(operations).toContain('job-name: Account, Settings and guest browser journey');
  });

  it('uploads browser failure diagnostics on both successful and failed runs without masking the original failure', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const operations = readRepoFile('.github/workflows/operations-browser.yml');
    const browser = readRepoFile('scripts/browser-smoke.mjs');
    const operationsBrowser = readRepoFile('scripts/browser-smoke-operations.mjs');
    const diagnostics = readRepoFile('scripts/browser-failure-diagnostics.mjs');

    expect(ci).toContain('name: Upload browser failure diagnostics');
    expect(ci).toContain('if: always()');
    expect(ci).toContain('retention-days: 7');
    expect(ci).toContain('steps.upload_browser_diagnostics.outputs.artifact-url');
    expect(operations).toContain('name: Upload operations browser failure diagnostics');
    expect(operations).toContain('if: always()');
    expect(operations).toContain('retention-days: 7');
    expect(operations).toContain('steps.upload_browser_diagnostics.outputs.artifact-url');

    for (const script of [browser, operationsBrowser]) {
      expect(script).toContain('tracing.start({ screenshots: true, snapshots: true, sources: true })');
      expect(script).toContain('captureBrowserFailureDiagnostics({');
      expect(script).toContain('throw error;');
    }
    expect(diagnostics).toContain('synthetic browser smoke data; no live broker session is used');
    expect(diagnostics).toContain('captureErrors');
  });

  it('links exact-run artifacts and distinguishes deterministic failures from transient infrastructure failures', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const operations = readRepoFile('.github/workflows/operations-browser.yml');
    const security = readRepoFile('.github/workflows/security.yml');
    const summary = readRepoFile('scripts/ci-failure-summary.mjs');

    for (const workflow of [ci, operations, security]) {
      expect(workflow).toContain('job-status: ${{ job.status }}');
      expect(workflow).toContain('failure-stages:');
    }
    expect(ci).toContain('steps.upload_coverage.outputs.artifact-url');
    expect(ci).toContain('steps.upload_browser_performance.outputs.artifact-url');
    expect(operations).toContain('steps.upload_performance_baseline.outputs.artifact-url');
    expect(summary).toContain('Do not use a rerun to turn a deterministic test');
    expect(summary).toContain('Retry only when the first-attempt logs specifically identify a transient');
    expect(summary).toContain('not evidence of success');
  });

  it('keeps diagnostics helpers in the CI-infrastructure change class', () => {
    const classifier = readRepoFile('scripts/ci-change-classifier.mjs');
    const tests = readRepoFile('scripts/ci-change-classifier.test.mjs');
    for (const path of [
      '.github/actions/ci-failure-summary/action.yml',
      'scripts/ci-failure-summary.mjs',
      'scripts/ci-failure-summary.test.mjs',
      'scripts/browser-failure-diagnostics.mjs',
      'scripts/browser-failure-diagnostics.test.mjs'
    ]) {
      expect(classifier).toContain("'" + path + "'");
      expect(tests).toContain("'" + path + "'");
    }
  });
});
