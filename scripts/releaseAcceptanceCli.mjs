import { validateReleaseAcceptance } from './releaseAcceptance.mjs';

const result = validateReleaseAcceptance(process.env);
if (!result.accepted) {
  console.error(`Release acceptance incomplete:\n- ${result.failures.join('\n- ')}`);
  process.exit(1);
}
console.log('Release acceptance evidence is complete.');
