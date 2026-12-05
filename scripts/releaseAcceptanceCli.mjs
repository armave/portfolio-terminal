import { readFile } from 'node:fs/promises';
import { validateReleaseAcceptance } from './releaseAcceptance.mjs';

const evidencePath = process.argv[2] || process.env.RELEASE_ACCEPTANCE_EVIDENCE_FILE;
const candidateSha = process.env.RELEASE_CANDIDATE_SHA || process.env.GITHUB_SHA;

if (!evidencePath) {
  console.error('Release acceptance incomplete: provide a candidate-bound JSON manifest path.');
  process.exitCode = 1;
} else if (!candidateSha) {
  console.error('Release acceptance incomplete: set RELEASE_CANDIDATE_SHA to the exact 40-character candidate commit.');
  process.exitCode = 1;
} else {
  try {
    const manifest = JSON.parse(await readFile(evidencePath, 'utf8'));
    const result = validateReleaseAcceptance(manifest, candidateSha);
    if (!result.accepted) {
      console.error(\`Release acceptance incomplete:\n- \${result.failures.join('\n- ')}\`);
      process.exitCode = 1;
    } else {
      console.log('Release acceptance evidence is complete for the exact candidate commit.');
    }
  } catch {
    console.error('Release acceptance incomplete: evidence file could not be read or parsed as JSON.');
    process.exitCode = 1;
  }
}
