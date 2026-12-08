const REQUIRED_GATES = [
  { id: 'live-broker', label: 'authenticated live broker evidence' },
  { id: 'live-market-depth', label: 'live Market Depth evidence' },
  { id: 'production-csp', label: 'production CSP response-header evidence' },
  { id: 'account-switch', label: 'authenticated account-switch browser evidence' },
  { id: 'account-deletion', label: 'account-deletion browser evidence' }
];

export const RELEASE_ACCEPTANCE_MAX_EVIDENCE_AGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1_000;
const SHA_PATTERN = /^[a-f0-9]{40}$/;
const ALLOWED_STATUSES = new Set(['PASS', 'FAIL', 'BLOCKED', 'NOT APPLICABLE']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidDateOnly(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1]) &&
    date.getUTCMonth() === Number(match[2]) - 1 &&
    date.getUTCDate() === Number(match[3]);
}

function isSafeEvidenceUrl(value) {
  if (typeof value !== 'string' || value.length > 2_048) return false;
  try {
    const url = new URL(value);
    const sensitiveParameter = /token|secret|password|api[_-]?key|sid|authorization|credential/i;
    const hasSensitiveQuery = [...url.searchParams.keys()].some(key => sensitiveParameter.test(key));
    const hasSensitiveFragment = [...new URLSearchParams(url.hash.slice(1)).keys()].some(key => sensitiveParameter.test(key));
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password &&
      !hasSensitiveQuery && !hasSensitiveFragment;
  } catch {
    return false;
  }
}

export function validateReleaseAcceptance(manifest, candidateSha, now = new Date()) {
  const failures = [];
  if (!isRecord(manifest)) {
    return { accepted: false, failures: ['release acceptance evidence manifest is missing or invalid'] };
  }
  if (manifest.schemaVersion !== 1) failures.push('release acceptance manifest schemaVersion must be 1');
  if (typeof candidateSha !== 'string' || !SHA_PATTERN.test(candidateSha)) {
    failures.push('expected candidate SHA must be a 40-character lowercase Git commit SHA');
  }
  if (typeof manifest.candidateSha !== 'string' || !SHA_PATTERN.test(manifest.candidateSha)) {
    failures.push('manifest candidateSha must be a 40-character lowercase Git commit SHA');
  } else if (typeof candidateSha === 'string' && manifest.candidateSha !== candidateSha) {
    failures.push('manifest candidateSha does not match the expected release commit');
  }
  if (manifest.environment !== 'production') failures.push('manifest environment must be production');
  const todayUtc = now instanceof Date && Number.isFinite(now.getTime())
    ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    : null;
  if (todayUtc === null) failures.push('release acceptance validation date is invalid');
  if (!Array.isArray(manifest.gates)) {
    failures.push('manifest gates must be an array');
    return { accepted: false, failures };
  }

  const gateIds = new Set();
  for (const gate of manifest.gates) {
    if (!isRecord(gate) || typeof gate.id !== 'string') {
      failures.push('manifest contains an invalid gate entry');
      continue;
    }
    if (gateIds.has(gate.id)) failures.push('manifest contains duplicate gate entries');
    gateIds.add(gate.id);
    if (!REQUIRED_GATES.some((required) => required.id === gate.id)) {
      failures.push('manifest contains an unknown gate identifier');
    }
    if (!ALLOWED_STATUSES.has(gate.status)) {
      failures.push('manifest contains a gate with an invalid status');
    }
  }

  for (const required of REQUIRED_GATES) {
    const matching = manifest.gates.filter((gate) => isRecord(gate) && gate.id === required.id);
    if (matching.length === 0) {
      failures.push(required.label + ' not recorded');
      continue;
    }
    const gate = matching[0];
    if (gate.status !== 'PASS') {
      failures.push(required.label + ' status must be PASS');
    }
    if (!isValidDateOnly(gate.date)) {
      failures.push(required.label + ' needs a valid YYYY-MM-DD evidence date');
    } else if (todayUtc !== null) {
      const evidenceUtc = Date.parse(gate.date + 'T00:00:00.000Z');
      const ageDays = Math.floor((todayUtc - evidenceUtc) / DAY_MS);
      if (ageDays < 0) {
        failures.push(required.label + ' date cannot be in the future');
      } else if (ageDays > RELEASE_ACCEPTANCE_MAX_EVIDENCE_AGE_DAYS) {
        failures.push(required.label + ' is older than ' + RELEASE_ACCEPTANCE_MAX_EVIDENCE_AGE_DAYS + ' days');
      }
    }
    if (typeof gate.environment !== 'string' || gate.environment.trim().toLowerCase() !== 'production' || gate.environment.length > 200) {
      failures.push(required.label + ' needs the exact production environment label');
    }
    if (!isSafeEvidenceUrl(gate.evidence)) {
      failures.push(required.label + ' needs an HTTPS evidence URL without embedded credentials');
    }
  }

  return { accepted: failures.length === 0, failures };
}
