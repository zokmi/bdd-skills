import { parseEvidenceArgs } from './lib/pdd-input.mjs';
import { reviewMask } from './lib/pdd-authorization.mjs';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('歷史重驗 --stage history --variant v1|v2 --review-dir DIR');
  console.log('正式核對 --stage authorize|prepare|verify --review-dir DIR --registry FILE --registry-sha256 SHA256');
  console.log('verify 可加入 --ledger-dir DIR 保存已驗簽回執，重送同輪不同內容會被拒絕。');
  console.log('登錄摘要須由受信任派工管道取得。任何階段均禁用 Proven。');
} else {
  const args = parseEvidenceArgs(['stage', 'variant', 'review-dir', 'registry', 'registry-sha256', 'ledger-dir']);
  const result = await reviewMask(args);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = { HISTORICAL: 0, AUTHORIZED: 0, PENDING: 2, PASS: 0, BLOCKED: 2, REJECTED: 1, FAIL: 1 }[result.verdict];
}
