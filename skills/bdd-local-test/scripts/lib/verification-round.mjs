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

async function expandRerun(file) {
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const { verificationPath, roundIndex, recorded, commitMatches } = receipt;
  if (receipt.verdict !== 'rerun' || typeof verificationPath !== 'string' || !verificationPath ||
      !Number.isSafeInteger(roundIndex) || roundIndex < 0 || typeof recorded?.head !== 'string' || !recorded.head ||
      !commitMatches || Object.keys(commitMatches).length !== 3) {
    throw new Error('需要 --compact-rerun 的 rerun 回執');
  }
  const round = readVerificationDocument(verificationPath)?.rounds[roundIndex];
  const { createHash } = await import('node:crypto');
  if (!round || round.head !== recorded.head || !Array.isArray(round.commits) ||
      createHash('sha256').update(JSON.stringify(round)).digest('hex') !== receipt.roundSha256) {
    throw new Error('原輪次與回執不符');
  }
  const rows = round.commits.map(({ sha, subject }) => ({ source: sha, target: sha, status: 'same', subject }));
  for (const status of ['missing', 'patch', 'subject']) {
    if (!Array.isArray(commitMatches[status])) throw new Error('回執缺少 commitMatches.' + status);
    for (const match of commitMatches[status]) {
      let index = match, target = null;
      if (status !== 'missing') {
        if (!Array.isArray(match) || match.length !== 2 || typeof match[1] !== 'string' || !match[1]) {
          throw new Error('回執的 commit 對照格式無效');
        }
        [index, target] = match;
      }
      if (!Number.isSafeInteger(index) || index < 0 || rows[index]?.status !== 'same') {
        throw new Error('回執的 commit 索引無效或重複');
      }
      Object.assign(rows[index], { status, target });
    }
  }
  console.log(JSON.stringify(rows));
  return 0;
}

export function readVerificationRound(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    file: string, index: string, head: string, part: string, 'expand-rerun': string,
  } });
  if (values['expand-rerun'] !== undefined) {
    if (Object.keys(values).length !== 1) throw new Error('--expand-rerun 須單獨使用');
    return expandRerun(values['expand-rerun']);
  }
  if (!values.file || !values.head) throw new Error('請以 --file 與 --head 指定回執的驗證紀錄及受測 HEAD');
  const index = Number(values.index);
  if (!Number.isSafeInteger(index) || index < 0 || String(index) !== values.index) throw new Error('roundIndex 無效');
  const doc = readVerificationDocument(values.file);
  if (!doc) throw new Error('找不到驗證紀錄：' + values.file);
  if (index >= doc.rounds.length) throw new Error('roundIndex 無效');
  const round = doc.rounds[index];
  if (round?.head !== values.head) throw new Error('受測 HEAD 與回執不符');
  if (values.part === undefined || values.part === 'round') {
    console.log(JSON.stringify(round));
    return 0;
  }
  const parts = {
    result: ['recordedAt', 'repo', 'branch', 'base', 'baseRef', 'result', 'dirtyPaths', 'revision', 'note'],
    snapshot: ['repo', 'recordedAt', 'worktreeSnapshot'],
    commits: ['commits'],
    scenarios: ['scenarios'],
    files: ['files', 'fileModes', 'fileScope', 'base', 'baseRef', 'dirtyPaths'],
    engineering: ['engineeringChecks', 'engineeringSources'],
  };
  if (!Object.hasOwn(parts, values.part)) throw new Error('--part 須為 round、result、snapshot、commits、scenarios、files 或 engineering');
  const result = { roundIndex: index, head: round.head };
  for (const field of parts[values.part]) result[field] = round[field];
  console.log(JSON.stringify(result));
  return 0;
}
