import { parseEvidenceArgs } from './lib/pdd-input.mjs';
import { analyzeRegressions } from './lib/pdd-regression.mjs';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  console.log('node pdd-regression.mjs --dir FEATURES --source DIR --scope FILE --scope-sha256 SHA256 --evidence DIR_OR_ZIP --run run1 --commit SHA --manifest-sha256 SHA256');
  console.log('僅分析 3B 排程對照。需要即時核對時另提供完整五個 --ci-* 參數。不授權執行或 Proven。');
  console.log('以 --next 分隔最多 16 組完整原件參數，只有第一組指定 --dir。');
} else {
  const groups = [[]];
  for (const arg of process.argv.slice(2)) {
    if (arg === '--next') groups.push([]);
    else groups.at(-1).push(arg);
  }
  const { dir, ...request } = parseEvidenceArgs(['dir'], groups[0]);
  const requests = [request, ...groups.slice(1).map(args => parseEvidenceArgs([], args))];
  const result = await analyzeRegressions(requests, dir);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = { ANALYZED: 0, REJECTED: 1, BLOCKED: 2 }[result.verdict];
}
