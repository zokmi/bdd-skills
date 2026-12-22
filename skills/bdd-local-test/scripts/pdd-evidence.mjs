import { parseEvidenceArgs } from './lib/pdd-input.mjs';
import { checkEvidence } from './lib/pdd-evidence.mjs';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('node pdd-evidence.mjs --source DIR --scope FILE --scope-sha256 SHA256 --evidence DIR_OR_ZIP --run run1 --commit SHA --manifest-sha256 SHA256');
  console.log('選用 GitHub 連線核對時另加 --ci-policy FILE --ci-policy-sha256 SHA256 --ci-run-id ID --ci-attempt N --ci-artifact-id ID');
} else {
  const result = await checkEvidence(parseEvidenceArgs());
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = { MATCHED: 0, REJECTED: 1, BLOCKED: 2 }[result.verdict];
}
