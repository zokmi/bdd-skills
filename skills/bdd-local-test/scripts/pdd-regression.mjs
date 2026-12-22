import { parseEvidenceArgs } from './lib/pdd-input.mjs';
import { analyzeRegressions } from './lib/pdd-regression.mjs';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('node pdd-regression.mjs --dir FEATURES --source DIR --scope FILE --scope-sha256 SHA256 --evidence DIR_OR_ZIP --run run1 --commit SHA --manifest-sha256 SHA256');
  console.log('僅分析 3B 排程對照。需要即時核對時另提供完整五個 --ci-* 參數。不授權執行或 Proven。');
} else {
  const { dir, ...request } = parseEvidenceArgs(['dir']);
  const result = await analyzeRegressions([request], dir);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = { ANALYZED: 0, REJECTED: 1, BLOCKED: 2 }[result.verdict];
}
