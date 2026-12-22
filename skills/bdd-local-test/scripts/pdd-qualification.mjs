import { parseEvidenceArgs } from './lib/pdd-input.mjs';
import { qualify } from './lib/pdd-qualification.mjs';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('node pdd-qualification.mjs --profile 3c-1 --source DIR --evidence DIR_OR_ZIP --tree TREE --manifest-sha256 SHA256');
  console.log('可信正例用 --profile 3c-1-ci，提供 3B 的完整 --scope、--scope-sha256、--commit、--run、--source、--evidence、--manifest-sha256 及五個 --ci-* 參數，不傳 --tree。');
  console.log('歷史對照用 --profile 3b 並傳入原 3B 參數。PASS 僅代表技術試算通過，禁用 Proven。');
} else {
  const result = await qualify(parseEvidenceArgs(['profile', 'tree']));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = { PASS: 0, FAIL: 1, REJECTED: 1, BLOCKED: 2 }[result.verdict];
}
