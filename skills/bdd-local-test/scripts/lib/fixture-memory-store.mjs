import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { transform } from './test-account-cipher.mjs';
import { keyOperation } from './auth-state.mjs';

const purpose = 'bdd-fixture-v1';
const maxBytes = 512 * 1024;
const suffix = '.bddfixture';
const hex = /^[a-f0-9]{64}$/;
export const maxAge = 86400000;

/** 使用固定順序的欄位製作隔離鍵，不在檔名寫入身分或業務資料。 */
export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** 由實際 checkout 取得 Git 共用目錄，驗證私有資料夾與使用者權限。 */
function location(repo) {
  const profile = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !profile || !/^[a-z]:[\\/]/i.test(profile) ||
      !path.isAbsolute(repo) || !path.isAbsolute(process.env.SystemRoot ?? '')) throw new Error();
  // 由指定 checkout 解析，不沿用呼叫端 Git hook 或其他倉庫的路徑。
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  }).trim();
  const git = fs.realpathSync.native(common);
  const project = digest([purpose, git]);
  const dir = path.join(profile, 'bdd-skills-fixtures-v1');
  for (let current = dir; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if ((stat && !stat.isDirectory()) || current.toLowerCase() === git.toLowerCase() ||
        fs.existsSync(path.join(current, '.git')) || fs.existsSync(path.join(current, '.bdd'))) throw new Error();
    if (current === path.dirname(current)) break;
  }
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./fixture-memory-directory.ps1', import.meta.url));
  execFileSync(shell, ['-NoProfile', '-NonInteractive', '-File', script], {
    stdio: 'ignore', timeout: 30000, windowsHide: true,
  });
  if (!fs.lstatSync(dir).isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) throw new Error();
  return { dir, project };
}

/** 限制已知索引格式，拒絕連結、共用檔案與過大輸入。 */
function existing(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error();
  return stat;
}

/** 在程序記憶體解開金鑰與索引，驗證後才讀取資料。 */
function open(file, scope) {
  const stat = existing(file);
  if (!stat) return [];
  if (!stat.size || stat.size > maxBytes) throw new Error();
  const bytes = fs.readFileSync(file);
  const length = bytes.readUInt32BE();
  if (!length || length + 32 >= bytes.length) throw new Error();
  const key = keyOperation('unwrap', scope, bytes.subarray(4, 4 + length), purpose);
  let plain;
  try {
    plain = transform('open', purpose + '/' + scope, key, bytes.subarray(4 + length));
    const doc = JSON.parse(plain);
    if (doc.version !== 1 || !Array.isArray(doc.entries) || doc.entries.some(row =>
      !hex.test(row.key) || !Number.isSafeInteger(row.checked) || !Number.isSafeInteger(row.expires) ||
      row.expires <= row.checked || row.expires - row.checked > maxAge)) throw new Error();
    return doc.entries;
  } finally { key.fill(0); plain?.fill(0); }
}

/** 每次更新產生獨立金鑰，只將密文寫入私有暫存後原子替換。 */
function replace(file, scope, entries) {
  const stat = existing(file);
  if (!entries.length) {
    if (stat) fs.unlinkSync(file);
    return;
  }
  const plain = Buffer.from(JSON.stringify({ version: 1, entries }));
  const key = randomBytes(32);
  try {
    const wrapped = keyOperation('wrap', scope, key, purpose);
    const data = transform('seal', purpose + '/' + scope, key, plain);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(wrapped.length);
    const bytes = Buffer.concat([size, wrapped, data]);
    if (bytes.length > maxBytes) throw new Error();
    const temp = file + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  } finally { plain.fill(0); key.fill(0); }
}

/** 排他處理同專案的讀寫、失效與清理。鎖有衝突時不覆寫其他程序的更新。 */
export async function withProject(repo, operation) {
  const { dir, project } = location(repo);
  const lock = path.join(dir, project + suffix + '.lock');
  try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); }
  catch (error) {
    if (error.code === 'EEXIST') return { status: 'busy' };
    throw error;
  }
  try {
    const prefix = project + '-';
    /** 範圍必須來自專案與已驗證身分的摘要。 */
    function index(scope) {
      if (!hex.test(scope)) throw new Error();
      const file = path.join(dir, prefix + scope + suffix);
      return { read: () => open(file, scope), save: entries => replace(file, scope, entries) };
    }
    /** 只列出此專案正確命名的檔案，外部呼叫者只取得統計。 */
    function scopes() {
      return fs.readdirSync(dir).filter(name => name.startsWith(prefix) && name.endsWith(suffix))
        .map(name => name.slice(prefix.length, -suffix.length)).filter(name => hex.test(name));
    }
    return await operation({ project, index, scopes });
  } finally { fs.unlinkSync(lock); }
}
