import { spawnSync } from 'node:child_process';

// 僅供固定版本的試點使用。PDD Kit 的 report 即使發現驗證錯誤也可能退出 0。
const run = spawnSync('pdd-kit', ['tool', 'pulse-csharp', 'report',
  'src/Schedule.cs', 'src/ScheduleSpots.cs', 'probes/OutsideDomain.cs'], { encoding: 'utf8' });
const text = run.stdout ?? '';
process.stdout.write(text);
process.stderr.write(run.stderr ?? '');
if (run.status !== 0 || !text.includes('palcs reports no diagnostic.')) process.exit(125);

// 只有已辨認的斷言失敗或反向案例意外通過才算攔截變異。格式或環境異常不計分。
const expected = new Set(['Func_Schedule_HasConflict', 'Func_ScheduleSpots_Examples', 'TranslationErrors',
  'Func_OutsideDomain_EmptyOld', 'Func_OutsideDomain_EmptyNew']);
let mismatch = false;
for (const section of text.split(/^\$ .*?\.exe .*? (?=\w+\.fst\r?$)/m).slice(1)) {
  const [, name, status] = /^(\w+)\.fst\r?\nexit (\d+)\r?$/m.exec(section) ?? [];
  if (!expected.delete(name)) process.exit(125);
  const verified = status === '0' && section.split(/\r?\n/).includes('F* says: Verified module: ' + name);
  const errors = section.split(/\r?\n/).filter(line => line.startsWith('ERROR '));
  const refused = status === '1' && errors.length === 1 && errors[0].startsWith('ERROR 19 ')
    && errors[0].includes('/' + name + '.fst:') && errors[0].includes('Failed to prove pure property');
  if ((!verified && !refused) || (verified && errors.length) || (name === 'TranslationErrors' && !verified)) process.exit(125);
  if (verified === name.startsWith('Func_OutsideDomain_')) mismatch = true;
}
process.exitCode = expected.size ? 125 : mismatch ? 1 : 0;
