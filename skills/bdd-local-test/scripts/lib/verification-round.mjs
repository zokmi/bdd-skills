import fs from 'node:fs';
import { parseArgs } from 'node:util';

const fullCommit = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function readJson(file) {
  return JSON.parse(utf8.decode(fs.readFileSync(file)));
}

export function readVerificationDocument(file) {
  let doc;
  try { doc = readJson(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!Array.isArray(doc?.rounds)) throw new Error('verification.json 的 rounds 必須是陣列');
  return doc;
}

async function expandRerun(file, exceptionsOnly) {
  const receipt = readJson(file);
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
  const exceptions = new Map();
  for (const status of ['missing', 'patch', 'subject']) {
    if (!Array.isArray(commitMatches[status])) throw new Error('回執缺少 commitMatches.' + status);
    for (const match of commitMatches[status]) {
      let index = match, target = null;
      if (status !== 'missing') {
        if (!Array.isArray(match) || match.length !== 2 || typeof match[1] !== 'string' || !fullCommit.test(match[1])) {
          throw new Error('回執的 commit 對照格式無效');
        }
        [index, target] = match;
      }
      if (!Number.isSafeInteger(index) || index < 0 || index >= round.commits.length || exceptions.has(index)) {
        throw new Error('回執的 commit 索引無效或重複');
      }
      exceptions.set(index, { status, target });
    }
  }
  function mapping({ sha, subject }, index) {
    const match = exceptions.get(index);
    return { source: sha, target: match ? match.target : sha, status: match?.status ?? 'same', subject };
  }
  const rows = exceptionsOnly
    ? [...exceptions.keys()].sort((a, b) => a - b).map(index => ({ index, ...mapping(round.commits[index], index) }))
    : round.commits.map(mapping);
  console.log(JSON.stringify(rows));
  return 0;
}

export function readVerificationRound(args) {
  const string = { type: 'string' };
  const { values } = parseArgs({ args, options: {
    file: string, index: string, head: string, part: string,
    check: { type: 'string', multiple: true }, path: { type: 'string', multiple: true }, commit: { type: 'string', multiple: true },
    'expand-rerun': string, 'exceptions-only': { type: 'boolean' },
  } });
  if (values['expand-rerun'] !== undefined) {
    if (Object.keys(values).some(key => !['expand-rerun', 'exceptions-only'].includes(key))) {
      throw new Error('--expand-rerun 須單獨使用或搭配 --exceptions-only');
    }
    return expandRerun(values['expand-rerun'], values['exceptions-only']);
  }
  if (values['exceptions-only']) throw new Error('--exceptions-only 須搭配 --expand-rerun');
  if (values.check && values.part !== 'engineering') throw new Error('--check 須搭配 --part engineering');
  if (values.path && !['files', 'scenarios'].includes(values.part)) throw new Error('--path 須搭配 --part files 或 scenarios');
  if (values.commit && (!['commits', 'commit-subjects'].includes(values.part) ||
      values.commit.some(sha => !fullCommit.test(sha)))) {
    throw new Error('--commit 須指定完整 SHA 並搭配 --part commits 或 commit-subjects');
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
    counts: ['result'],
    commits: ['commits'],
    'commit-subjects': ['commits'],
    scenarios: ['scenarios'],
    files: ['files', 'fileModes', 'fileScope', 'base', 'baseRef', 'dirtyPaths'],
    engineering: ['engineeringChecks', 'engineeringSources'],
  };
  if (!Object.hasOwn(parts, values.part)) throw new Error('--part 須為 round、result、counts、snapshot、commits、commit-subjects、scenarios、files 或 engineering');
  const result = { roundIndex: index, head: round.head };
  for (const field of parts[values.part]) result[field] = round[field];
  if (values.commit) {
    if (round.commits != null && !Array.isArray(round.commits)) throw new Error('驗證輪次的 commits 須為陣列');
    const requested = new Set(values.commit.map(sha => sha.toLowerCase()));
    const missing = new Set(requested);
    result.commits = (round.commits ?? []).filter(row => {
      const sha = typeof row?.sha === 'string' && row.sha.toLowerCase();
      if (!requested.has(sha)) return false;
      missing.delete(sha);
      return true;
    });
    if (missing.size) throw new Error('驗證輪次未記錄 commit：' + missing.values().next().value);
  }
  if (values.part === 'commit-subjects' && Array.isArray(result.commits)) {
    result.commits = result.commits.map(({ sha, subject }) => ({ sha, subject }));
  }
  if (values.check) {
    const selected = new Set(values.check);
    result.engineeringChecks = (round.engineeringChecks ?? []).filter(id => selected.has(id));
    const recorded = new Set(result.engineeringChecks);
    for (const id of selected) {
      if (!recorded.has(id)) throw new Error('驗證輪次未記錄工程檢查：' + id);
    }
    if (round.engineeringSources) result.engineeringSources = round.engineeringSources.filter(row => selected.has(row.id));
  } else if (values.path && values.part === 'scenarios') {
    const paths = new Set(values.path);
    const found = new Set();
    result.scenarios = (round.scenarios ?? []).filter(row => {
      if (!paths.has(row?.path)) return false;
      found.add(row.path);
      return true;
    });
    for (const name of paths) {
      if (!found.has(name)) throw new Error('驗證輪次未記錄情境路徑：' + name);
    }
  } else if (values.path) {
    const paths = new Set(values.path);
    for (const name of paths) {
      if (!Object.hasOwn(round.files ?? {}, name)) throw new Error('驗證輪次未記錄路徑：' + name);
    }
    for (const key of ['files', 'fileModes']) {
      const entries = round[key];
      if (entries) result[key] = Object.fromEntries([...paths].filter(name => Object.hasOwn(entries, name)).map(name => [name, entries[name]]));
    }
    if (round.dirtyPaths) result.dirtyPaths = round.dirtyPaths.filter(name => {
      if (paths.has(name)) return true;
      // Existing records render a rename as "source -> destination". Keep it for either endpoint.
      for (let cut = name.indexOf(' -> '); cut >= 0; cut = name.indexOf(' -> ', cut + 4)) {
        if (paths.has(name.slice(0, cut)) || paths.has(name.slice(cut + 4))) return true;
      }
      return false;
    });
  }
  console.log(JSON.stringify(result));
  return 0;
}
