import { appendFile, readFile } from 'node:fs/promises';
import { validateReleaseAcceptance } from './releaseAcceptance.mjs';
import { parseReleaseAcceptanceManifestFromBody } from './releaseAcceptanceManifest.mjs';

const evidencePath = process.argv[2] || process.env.RELEASE_ACCEPTANCE_EVIDENCE_FILE;
const candidateSha = process.env.RELEASE_CANDIDATE_SHA || process.env.GITHUB_SHA;
const now = new Date();

const summaryCell = value => String(value ?? '').replace(/[\\r\\n]+/g, ' ').replaceAll('|', '\\\\|').slice(0, 120);\n\nasync function publishSummary(manifest, result, error) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [
    '## Production release acceptance',
    '',
    '| Field | Value |',
    '|---|---|',
    '| Candidate PR head SHA | ' + (candidateSha || 'missing') + ' |',
    '| Evidence source | ' + (evidencePath ? 'local manifest file' : 'pull request description') + ' |',
    '| Validation date (UTC) | ' + now.toISOString().slice(0, 10) + ' |',
    '| Result | ' + (result?.accepted ? 'PASS' : 'BLOCKED') + ' |',
    ''
  ];
  if (result && manifest && Array.isArray(manifest.gates)) {
    lines.push('| Gate | Status | Evidence date |');
    lines.push('|---|---|---|');
    for (const gate of manifest.gates) {
      if (!gate || typeof gate !== 'object') continue;
      lines.push('| ' + summaryCell(gate.id || 'invalid') + ' | ' + summaryCell(gate.status || 'missing') + ' | ' + summaryCell(gate.date || 'missing') + ' |');
    }
    lines.push('');
  }
  if (error) lines.push('**Validation error:** ' + error, '');
  if (result && !result.accepted) {
    lines.push('**Blocking findings**', '', ...result.failures.map(failure => '- ' + failure), '');
  }
  if (result?.accepted) {
    lines.push('All five required production evidence gates are present, current, HTTPS-linked, and bound to this exact PR head SHA.', '');
  }
  await appendFile(summaryPath, lines.join('\n') + '\n');
}

async function main() {
  if (!candidateSha) {
    const message = 'Release acceptance incomplete: the exact candidate SHA is missing.';
    console.error(message);
    await publishSummary(null, null, message);
    process.exitCode = 1;
    return;
  }

  let manifest;
  try {
    if (evidencePath) {
      manifest = JSON.parse(await readFile(evidencePath, 'utf8'));
    } else {
      manifest = parseReleaseAcceptanceManifestFromBody(process.env.RELEASE_ACCEPTANCE_PR_BODY);
    }
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : 'Release acceptance evidence could not be read or parsed.';
    console.error('Release acceptance incomplete: ' + message);
    await publishSummary(null, null, message);
    process.exitCode = 1;
    return;
  }

  const result = validateReleaseAcceptance(manifest, candidateSha, now);
  await publishSummary(manifest, result, null);
  if (!result.accepted) {
    console.error('Release acceptance incomplete:\n- ' + result.failures.join('\n- '));
    process.exitCode = 1;
    return;
  }
  console.log('Release acceptance evidence is complete and current for the exact candidate commit.');
}

await main();
