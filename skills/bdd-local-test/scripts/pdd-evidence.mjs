import { parseArgs } from 'node:util';
import { checkEvidence } from './lib/pdd-evidence.mjs';

const names = ['source', 'scope', 'scope-sha256', 'evidence', 'run', 'commit', 'manifest-sha256',
  'ci-policy', 'ci-policy-sha256', 'ci-run-id', 'ci-attempt', 'ci-artifact-id'];

/** 僅接收明列且不重複的參數，避免以第二個選項覆蓋已核對的基準。 */
function argumentsForCheck() {
  const options = Object.fromEntries(names.map(key => [key, { type: 'string', multiple: true }]));
  const { values } = parseArgs({ options });
  if (Object.values(values).some(list => list.length !== 1)) return {};
  return Object.fromEntries(names.map(key => [key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), values[key]?.[0]]));
}

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('node pdd-evidence.mjs --source DIR --scope FILE --scope-sha256 SHA256 --evidence DIR_OR_ZIP --run run1 --commit SHA --manifest-sha256 SHA256');
  console.log('選用 GitHub 連線核對時另加 --ci-policy FILE --ci-policy-sha256 SHA256 --ci-run-id ID --ci-attempt N --ci-artifact-id ID');
} else {
  let args;
  try { args = argumentsForCheck(); } catch { args = {}; }
  const result = await checkEvidence(args);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = { MATCHED: 0, REJECTED: 1, BLOCKED: 2 }[result.verdict];
}
