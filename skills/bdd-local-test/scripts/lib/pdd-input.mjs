import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { isSafePathComponent } from './archive-limits.mjs';
import { openZip } from './zip-io.mjs';

// 3A 最大原件約 68 KiB。限制只適用於這個選用的試點。
const maxBytes = 256 * 1024;
const maxEntries = 512;

/** 只接受明列且不重複的參數。試算專用欄位須由另一個入口啟用。 */
export function parseEvidenceArgs(extra = [], args = process.argv.slice(2)) {
  const names = ['source', 'scope', 'scope-sha256', 'evidence', 'run', 'commit', 'manifest-sha256',
    'ci-policy', 'ci-policy-sha256', 'ci-run-id', 'ci-attempt', 'ci-artifact-id', ...extra];
  const options = Object.fromEntries(names.map(key => [key, { type: 'string', multiple: true }]));
  try {
    const { values } = parseArgs({ options, args });
    if (Object.values(values).some(list => list.length !== 1)) return {};
    return Object.fromEntries(names.map(key => [key.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), values[key]?.[0]]));
  } catch { return {}; }
}

/** 僅公開核對器自己的固定診斷，不洩露原件、命令或絕對路徑。 */
export class EvidenceError extends Error {
  constructor(reason, verdict) {
    super(reason);
    this.verdict = verdict;
  }
}

/** 已確認不一致時拒絕，缺少判定依據時阻塞。 */
export function requireEvidence(condition, reason, verdict = 'REJECTED') {
  if (!condition) throw new EvidenceError(reason, verdict);
}

/** 以原始位元組或指定的 UTF-8 文字計算小寫摘要。 */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 範圍與報告皆限定兩格縮排及 LF，拒絕重複鍵被 JSON.parse 靜默覆寫。 */
export function readCanonicalJson(text) {
  const data = JSON.parse(text);
  requireEvidence(JSON.stringify(data, null, 2) + '\n' === text, 'json-format');
  return data;
}

/** 限定試點使用的 ASCII 相對路徑，跨平台拒絕保留名稱和重複項。 */
function register(names, name) {
  requireEvidence(name.length <= 180 && /^[A-Za-z0-9_./-]+$/.test(name) &&
    name.split('/').every(isSafePathComponent), 'unsafe-path');
  const key = name.toLowerCase();
  requireEvidence(!names.has(key), 'duplicate-path');
  names.add(key);
}

/** 只從呼叫端指定的根目錄逐段讀取固定檔名，不跟隨原件內的連結。 */
export async function localBytes(root, name) {
  let file = root;
  let info = await lstat(file);
  if (name) {
    for (const component of name.split('/')) {
      requireEvidence(info.isDirectory() && isSafePathComponent(component), 'unsafe-path');
      file = path.join(file, component);
      info = await lstat(file);
    }
  }
  requireEvidence(info.isFile() && info.nlink === 1 && info.size <= maxBytes, 'unsafe-file');
  return readFile(file);
}

/** 以既有 ZIP 讀取器檢查 CRC、大小與連結，不解壓至檔案系統。 */
async function withReader(location, run, requireZip, inspect) {
  const stat = await lstat(location);
  requireEvidence(!requireZip || !stat.isDirectory(), 'ci-original-zip', 'BLOCKED');
  if (stat.isDirectory()) return inspect(name => localBytes(location, run + '/' + name));
  requireEvidence(stat.isFile() && stat.nlink === 1 && stat.size <= 8 * 1024 ** 2, 'unsafe-archive');
  // CI 必須核對實際解析的同一份原始 ZIP 位元組，不重新開啟路徑計算摘要。
  const bytes = requireZip ? await readFile(location) : null;
  const zip = await openZip(bytes ?? location, { maxEntries, readTimestamps: false });
  try {
    const names = new Set();
    const entries = new Map();
    for (const entry of zip.entries) {
      register(names, entry.isDirectory ? entry.name.replace(/\/$/, '') : entry.name);
      requireEvidence(!entry.isSymlink && entry.size <= maxBytes, 'unsafe-entry');
      if (!entry.isDirectory) entries.set(entry.name, entry);
    }
    return await inspect(async name => {
      const entry = entries.get(run + '/' + name);
      requireEvidence(entry, 'missing-file', 'BLOCKED');
      return buffer(await entry.open());
    }, bytes && { size: bytes.length, digest: 'sha256:' + sha256(bytes) }, entries.size);
  } finally {
    await zip.close();
  }
}

/** 僅讀取固定清單內的核對目標。其他輪次及探索紀錄不參與判定。 */
export async function readArtifacts({ evidence, run, manifestSha256 }, required, requireZip = false, exact = false) {
  return withReader(evidence, run, requireZip, async (read, archive, fileCount) => {
    const sums = await read('SHA256SUMS');
    requireEvidence(sha256(sums) === manifestSha256, 'manifest-digest');
    const rows = sums.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    // 產品原件僅接受預審的完整檔案集合，歷史排程仍保留原契約。
    if (exact) {
      requireEvidence(rows.length === required.length && fileCount === required.length + 1, 'artifact-set');
    }
    requireEvidence(rows.length <= maxEntries, 'manifest-limit');
    const names = new Set();
    const checksums = new Map();
    for (const row of rows) {
      const match = /^([a-f0-9]{64})  \.\/(.+)$/.exec(row);
      requireEvidence(match, 'manifest-format');
      register(names, match[2]);
      checksums.set(match[2], match[1]);
    }
    const files = new Map();
    for (const name of required) {
      requireEvidence(checksums.has(name), 'missing-file', 'BLOCKED');
      const data = await read(name);
      requireEvidence(sha256(data) === checksums.get(name), 'artifact-digest:' + name);
      files.set(name, data.toString('utf8'));
    }
    return { files, archive };
  });
}
