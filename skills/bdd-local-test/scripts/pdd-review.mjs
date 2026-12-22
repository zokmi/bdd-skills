import { parseEvidenceArgs } from './lib/pdd-input.mjs';
import { reviewProof } from './lib/pdd-review.mjs';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('沿用 3C-1 CI 參數，移除 --profile，加入 --review-dir DIR --dispatch-sha256 SHA256');
  console.log('--stage prepare 輸出待審主體。--stage verify 另需 --proof-sha256 SHA256。僅模擬，禁用 Proven。');
} else {
  const result = await reviewProof(parseEvidenceArgs(['review-dir', 'dispatch-sha256', 'proof-sha256', 'stage']));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = { PASS: 0, FAIL: 1, REJECTED: 1, BLOCKED: 2, PENDING: 2 }[result.verdict];
}
