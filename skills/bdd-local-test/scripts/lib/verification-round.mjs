import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { requireUniqueReceiptOptions } from './receipt-options.mjs';
import { safeRemoteUrl } from './verification-git.mjs';
import { parseArgs } from 'node:util';

const fullCommit = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const parts = {
  result: ['recordedAt', 'repo', 'branch', 'base', 'baseRef', 'result', 'dirtyPaths', 'revision', 'note'],
  snapshot: ['repo', 'recordedAt', 'worktreeSnapshot'],
  counts: ['result'],
  inventory: [],
  commits: ['commits'],
  'commit-shas': ['commits'],
  'commit-subjects': ['commits'],
  scenarios: ['scenarios'],
  files: ['files', 'fileModes', 'fileScope', 'base', 'baseRef', 'dirtyPaths'],
  engineering: ['engineeringChecks', 'engineeringSources'],
};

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

export function parseVerificationIndex(rawIndex, head) {
  if (!fullCommit.test(head)) throw new Error('受測 HEAD 須為完整 Git SHA');
  const index = Number(rawIndex);
  if (!Number.isSafeInteger(index) || index < 0 || String(index) !== rawIndex) {
    throw new Error('roundIndex 無效');
  }
  return index;
}

/** 驗明索引及受測版本，不得透過整筆或部分輸出帶出舊版保存的敏感網址。 */
export function verifiedRound(rounds, index, head) {
  if (index < 0 || index >= rounds.length) throw new Error('roundIndex 無效');
  const recorded = rounds[index]?.head;
  if (typeof recorded !== 'string' || recorded.toLowerCase() !== head.toLowerCase()) {
    throw new Error('受測 HEAD 與回執不符');
  }
  const url = rounds[index].repo?.url;
  if (url !== undefined && (typeof url !== 'string' || safeRemoteUrl(url) !== url)) {
    throw new Error('舊紀錄含敏感遠端或無效網址，請保護原件並重新存證');
  }
  return rounds[index];
}

function checkRoundDigest(round, digest) {
  if (createHash('sha256').update(JSON.stringify(round)).digest('hex') !== digest.toLowerCase()) {
    throw new Error('原輪次與回執不符');
  }
}

async function expandRerun(file, exceptionsOnly) {
  const receipt = readJson(file);
  if (!receipt || typeof receipt !== 'object') throw new Error('需要 --compact-rerun 的 rerun 回執');
  const { verificationPath, roundIndex, recorded, commitMatches } = receipt;
  if (receipt.verdict !== 'rerun' || typeof verificationPath !== 'string' || !verificationPath ||
      !Number.isSafeInteger(roundIndex) || roundIndex < 0 || typeof recorded?.head !== 'string' || !fullCommit.test(recorded.head) ||
      typeof receipt.roundSha256 !== 'string' || !/^[a-f\d]{64}$/.test(receipt.roundSha256) ||
      !commitMatches || Object.keys(commitMatches).length !== 3) {
    throw new Error('需要 --compact-rerun 的 rerun 回執');
  }
  const exceptions = new Map();
  let lastIndex = -1;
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
      if (!Number.isSafeInteger(index) || index < 0 || exceptions.has(index)) {
        throw new Error('回執的 commit 索引無效或重複');
      }
      exceptions.set(index, { status, target });
      lastIndex = Math.max(lastIndex, index);
    }
  }
  const round = readVerificationDocument(verificationPath)?.rounds[roundIndex];
  if (!round || round.head !== recorded.head || !Array.isArray(round.commits)) throw new Error('原輪次與回執不符');
  if (lastIndex >= round.commits.length) throw new Error('回執的 commit 索引無效或重複');
  checkRoundDigest(round, receipt.roundSha256);
  function mapping(row, index) {
    if (typeof row?.sha !== 'string' || !fullCommit.test(row.sha)) throw new Error('原輪次的來源 commit SHA 無效：' + index);
    const { sha, subject } = row;
    const match = exceptions.get(index);
    if (match?.target && match.target.toLowerCase() === sha.toLowerCase()) throw new Error('回執的 commit 對照須使用不同的目標 SHA：' + index);
    return { source: sha, target: match ? match.target : sha, status: match?.status ?? 'same', subject };
  }
  const rows = exceptionsOnly
    ? [...exceptions.keys()].sort((a, b) => a - b).map(index => ({ index, ...mapping(round.commits[index], index) }))
    : round.commits.map(mapping);
  console.log(JSON.stringify(rows));
  return 0;
}

function roundInventory(round) {
  const inventory = {};
  for (const key of ['commits', 'engineeringChecks', 'engineeringSources', 'dirtyPaths']) {
    if (!Object.hasOwn(round, key)) continue;
    if (!Array.isArray(round[key])) throw new Error('驗證輪次的 ' + key + ' 須為陣列');
    inventory[key] = round[key].length;
  }
  if (Object.hasOwn(round, 'files')) {
    if (!round.files || typeof round.files !== 'object' || Array.isArray(round.files)) throw new Error('無效的檔案對照表');
    inventory.files = Object.keys(round.files).length;
  }
  if (Object.hasOwn(round, 'scenarios')) {
    if (!Array.isArray(round.scenarios)) throw new Error('無效的情境清單');
    const paths = new Set();
    let ids = 0, complete = true;
    for (const row of round.scenarios) {
      if (typeof row?.path !== 'string' || !row.path) throw new Error('無效的情境路徑');
      paths.add(row.path);
      if (row.ids === undefined) complete = false;
      else if (!Array.isArray(row.ids)) throw new Error('無效的情境 ID 清單');
      else ids += row.ids.length;
    }
    inventory.features = paths.size;
    inventory.scenarioRows = round.scenarios.length;
    if (complete) inventory.scenarioIdEntries = ids;
  }
  return inventory;
}

export function readVerificationRound(args) {
  const string = { type: 'string' };
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    'round-sha256': { type: 'string', multiple: true }, file: string, index: string, head: string, part: { type: 'string', multiple: true },
    'source-files': { type: 'boolean' }, 'feature-path': { type: 'string', multiple: true }, 'file-path': { type: 'string', multiple: true },
    role: string, scenario: { type: 'string', multiple: true },
    check: { type: 'string', multiple: true }, path: { type: 'string', multiple: true }, commit: { type: 'string', multiple: true },
    'expand-rerun': string, 'exceptions-only': { type: 'boolean' },
  } });
  requireUniqueReceiptOptions(tokens, ["file","head","index","expand-rerun","role"]);
  if (values['expand-rerun'] !== undefined) {
    if (Object.keys(values).some(key => !['expand-rerun', 'exceptions-only'].includes(key))) {
      throw new Error('--expand-rerun 須單獨使用或搭配 --exceptions-only');
    }
    return expandRerun(values['expand-rerun'], values['exceptions-only']);
  }
  if (values['exceptions-only']) throw new Error('--exceptions-only 須搭配 --expand-rerun');
  const digest = values['round-sha256'];
  if (digest && (digest.length !== 1 || !/^[a-f0-9]{64}$/i.test(digest[0]))) {
    throw new Error('--round-sha256 須為單一完整輪次雜湊');
  }
  const selectedParts = new Set(values.part ?? ['round']);
  for (const part of selectedParts) {
    if (part !== 'round' && !Object.hasOwn(parts, part)) {
      throw new Error('--part 須為 round、' + Object.keys(parts).join('、'));
    }
  }
  if (selectedParts.has('round') && selectedParts.size > 1) throw new Error('--part round 須單獨使用');
  const subjectsOnly = selectedParts.has('commit-subjects');
  const shasOnly = selectedParts.has('commit-shas');
  const commitViews = ['commits', 'commit-subjects', 'commit-shas'].filter(view => selectedParts.has(view));
  if (commitViews.length > 1) throw new Error('--part ' + commitViews.join(' 與 ') + ' 不可並用');
  if (values.role !== undefined && (!selectedParts.has('scenarios') || !['changed', 'regression'].includes(values.role))) {
    throw new Error('--role 須為 changed 或 regression 並搭配 --part scenarios');
  }
  if (values.check && !selectedParts.has('engineering')) throw new Error('--check 須搭配 --part engineering');
  if (values.path && selectedParts.has('files') === selectedParts.has('scenarios')) {
    throw new Error('--path 須搭配 --part files 或 scenarios，兩者擇一');
  }
  function pathsFor(part, key) {
    const explicit = values[key];
    if (explicit && (!selectedParts.has(part) || values.path || explicit.some(name => !name.trim()))) {
      throw new Error('--' + key + ' 須指定非空路徑並搭配 --part ' + part + '，不可與 --path 混用');
    }
    const paths = explicit ?? (selectedParts.has(part) && values.path);
    return paths ? new Set(paths) : null;
  }
  const featurePaths = pathsFor('scenarios', 'feature-path');
  let filePaths = pathsFor('files', 'file-path');
  if (values['source-files']) {
    if (!values.check || !selectedParts.has('files') || filePaths || values.check.some(id => !id.trim())) {
      throw new Error('--source-files 須搭配 --check 和 --part files，不能另指定檔案路徑');
    }
    filePaths = new Set();
  }
  const queries = new Map();
  if (values.scenario) {
    const invalid = '--scenario 須搭配單一 --path 或在每個 --feature-path 後指定非空 ID';
    if (!featurePaths || values.scenario.some(id => !id.trim())) throw new Error(invalid);
    const register = (name, id) => {
      if (!name?.trim()) throw new Error(invalid);
      if (!queries.has(name)) queries.set(name, { ids: new Set(), missing: new Set() });
      const query = queries.get(name);
      query.ids.add(id);
      query.missing.add(id);
    };
    if (featurePaths.size === 1) {
      const [name] = featurePaths;
      for (const id of values.scenario) register(name, id);
    } else {
      if (values.path) throw new Error(invalid);
      let current, filled = true;
      for (const token of tokens) {
        if (token.name === 'feature-path') {
          if (!filled) throw new Error(invalid);
          current = token.value;
          filled = false;
        } else if (token.name === 'scenario') {
          register(current, token.value);
          filled = true;
        }
      }
      if (!filled) throw new Error(invalid);
    }
  }
  if (values.commit && (!commitViews.length ||
      values.commit.some(sha => !fullCommit.test(sha)))) {
    throw new Error('--commit 須指定完整 SHA 並搭配 --part commits、commit-subjects 或 commit-shas');
  }
  if (!values.file || !values.head) throw new Error('請以 --file 與 --head 指定回執的驗證紀錄及受測 HEAD');
  const index = parseVerificationIndex(values.index, values.head);
  const doc = readVerificationDocument(values.file);
  if (!doc) throw new Error('找不到驗證紀錄：' + values.file);
  const round = verifiedRound(doc.rounds, index, values.head);
  if (digest) checkRoundDigest(round, digest[0]);
  if (selectedParts.has('round')) {
    console.log(JSON.stringify(round));
    return 0;
  }
  const result = { roundIndex: index, head: round.head };
  if (selectedParts.has('inventory')) result.inventory = roundInventory(round);
  for (const part of selectedParts) {
    for (const field of parts[part]) result[field] = round[field];
  }
  function projectCommit(row) {
    if (!shasOnly) return subjectsOnly ? { sha: row.sha, subject: row.subject } : row;
    if (typeof row?.sha !== 'string' || !fullCommit.test(row.sha)) throw new Error('驗證輪次的 commit SHA 無效');
    return row.sha;
  }
  if (shasOnly && round.commits !== undefined && !Array.isArray(round.commits)) throw new Error('驗證輪次的 commits 須為陣列');
  if (values.commit) {
    if (round.commits != null && !Array.isArray(round.commits)) throw new Error('驗證輪次的 commits 須為陣列');
    const requested = new Map();
    for (const sha of values.commit) requested.set(sha.toLowerCase(), false);
    const commits = [];
    for (const row of round.commits ?? []) {
      const sha = typeof row?.sha === 'string' && row.sha.toLowerCase();
      if (!requested.has(sha)) continue;
      requested.set(sha, true);
      commits.push(projectCommit(row));
    }
    for (const [sha, found] of requested) if (!found) throw new Error('驗證輪次未記錄 commit：' + sha);
    result.commits = commits;
  } else if ((subjectsOnly || shasOnly) && Array.isArray(result.commits)) {
    result.commits = result.commits.map(projectCommit);
  }
  if (values.check) {
    const selected = new Set(values.check);
    result.engineeringChecks = (round.engineeringChecks ?? []).filter(id => selected.has(id));
    const recorded = new Set(result.engineeringChecks);
    for (const id of selected) {
      if (!recorded.has(id)) throw new Error('驗證輪次未記錄工程檢查：' + id);
    }
    if (round.engineeringSources) result.engineeringSources = round.engineeringSources.filter(row => selected.has(row.id));
    if (values['source-files']) {
      for (const row of result.engineeringSources ?? []) {
        if (!selected.delete(row.id) || typeof row.path !== 'string' || !row.path.trim()) {
          throw new Error('工程來源重複或路徑無效：' + row.id);
        }
        filePaths.add(row.path);
      }
      if (selected.size) throw new Error('驗證輪次缺少工程來源：' + selected.values().next().value);
    }
  }
  if (featurePaths || values.role) {
    const paths = featurePaths ?? new Set();
    const found = new Set();
    result.scenarios = (round.scenarios ?? []).filter(row => {
      if (values.role && row?.role !== values.role) return false;
      if (paths.size && !paths.has(row?.path)) return false;
      found.add(row.path);
      if (queries.size) {
        const { ids, missing } = queries.get(row.path);
        if (!Array.isArray(row.ids)) throw new Error('情境缺少 ID 清單：' + row.path);
        let matched = false;
        for (const id of row.ids) {
          if (!ids.has(id)) continue;
          missing.delete(id);
          matched = true;
        }
        return matched;
      }
      return true;
    });
    for (const name of paths) {
      if (!found.has(name)) throw new Error('驗證輪次未記錄情境路徑：' + name);
    }
    for (const [name, { missing }] of queries) {
      if (missing.size) throw new Error('驗證輪次 ' + index + ' 未記錄情境：' + name + ' ' + [...missing].join('、'));
    }
  }
  if (filePaths) {
    for (const entries of [round.files, round.fileModes]) {
      if (entries != null && (typeof entries !== 'object' || Array.isArray(entries))) throw new Error('驗證輪次的檔案版本須為路徑對照表');
    }
    const paths = filePaths;
    const files = Object.create(null);
    const modes = round.fileModes ? Object.create(null) : null;
    for (const name of paths) {
      if (!Object.hasOwn(round.files ?? {}, name)) throw new Error('驗證輪次未記錄路徑：' + name);
      files[name] = round.files[name];
      if (modes && Object.hasOwn(round.fileModes, name)) modes[name] = round.fileModes[name];
    }
    result.files = files;
    if (modes) result.fileModes = modes;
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
