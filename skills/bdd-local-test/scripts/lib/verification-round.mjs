import fs from 'node:fs';
import { parseArgs } from 'node:util';

export function readVerificationDocument(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const doc = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(doc?.rounds)) throw new Error('verification.json 的 rounds 必須是陣列');
  return doc;
}

export function readVerificationRound(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    file: string, index: string, head: string, part: { type: 'string', default: 'round' },
  } });
  if (!values.file || !values.head) throw new Error('請以 --file 與 --head 指定回執的驗證紀錄及受測 HEAD');
  const index = Number(values.index);
  if (!Number.isSafeInteger(index) || index < 0 || String(index) !== values.index) throw new Error('roundIndex 無效');
  const doc = readVerificationDocument(values.file);
  if (!doc) throw new Error('找不到驗證紀錄：' + values.file);
  if (index >= doc.rounds.length) throw new Error('roundIndex 無效');
  const round = doc.rounds[index];
  if (round?.head !== values.head) throw new Error('受測 HEAD 與回執不符');
  if (values.part === 'round') {
    console.log(JSON.stringify(round));
    return 0;
  }
  const parts = {
    result: ['recordedAt', 'repo', 'branch', 'base', 'baseRef', 'result', 'dirtyPaths', 'revision', 'note'],
    commits: ['commits'],
    scenarios: ['scenarios'],
    files: ['files', 'fileModes', 'fileScope', 'base', 'baseRef', 'dirtyPaths'],
    engineering: ['engineeringChecks', 'engineeringSources'],
  };
  if (!Object.hasOwn(parts, values.part)) throw new Error('--part 須為 round、result、commits、scenarios、files 或 engineering');
  const result = { roundIndex: index, head: round.head };
  for (const field of parts[values.part]) result[field] = round[field];
  console.log(JSON.stringify(result));
  return 0;
}
