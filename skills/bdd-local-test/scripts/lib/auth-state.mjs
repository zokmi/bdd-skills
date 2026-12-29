import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { childEnvironment } from './child-environment.mjs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { transform } from './test-account-cipher.mjs';
import { withCredential } from './test-account.mjs';

const namePattern = /^([a-f0-9]{64})\.bddstate$/;
const limit = 16 * 1024 * 1024;
const day = 86400000;

function directory() {
  if (process.platform !== 'win32' || !path.isAbsolute(process.env.LOCALAPPDATA ?? '')) {
    throw new Error('Windows user profile required');
  }
  return path.join(process.env.LOCALAPPDATA, 'bdd-skills', 'auth');
}

/** 透過私有管線，以 Windows 目前使用者及指定用途保護或解開資料金鑰。 */
export function keyOperation(action, id, input, purpose = 'bdd-state-v1') {
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = fileURLToPath(new URL('./auth-state-key.ps1', import.meta.url));
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', script, action, id, purpose], {
    input: input.toString('base64'), windowsHide: true, timeout: 90000, env: childEnvironment(),
  });
  if (result.status !== 0 || !result.stdout.length) throw new Error('State key unavailable');
  try { return Buffer.from(result.stdout.toString('ascii'), 'base64'); }
  finally { result.stdout.fill(0); }
}

function validate(state) {
  if (!Array.isArray(state?.cookies) || !Array.isArray(state.origins)) throw new Error('Invalid state');
  return state;
}

// Serialize replacements and expiry checks so pruning cannot remove a newer save.
function locked(file, operation) {
  const id = namePattern.exec(path.basename(file))?.[1];
  if (!id || path.dirname(file) !== directory()) throw new Error('Invalid state path');
  const lock = file + '.lock';
  fs.closeSync(fs.openSync(lock, 'wx', 0o600));
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error('Invalid state file');
    return operation(id);
  } finally { fs.unlinkSync(lock); }
}

export function saveState(file, state, now = Date.now()) {
  const plain = Buffer.from(JSON.stringify({ expires: now + day, state: validate(state) }));
  const key = randomBytes(32);
  try {
    if (plain.length > limit) throw new Error('State too large');
    fs.mkdirSync(directory(), { recursive: true, mode: 0o700 });
    locked(file, id => {
      const wrapped = keyOperation('wrap', id, key);
      const data = transform('seal', 'bdd-state-v1/' + id, key, plain);
      const tmp = file + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(tmp, wrapped.toString('base64') + ':' + data.toString('base64'), { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, file);
      } finally { fs.rmSync(tmp, { force: true }); }
    });
  } finally { key.fill(0); plain.fill(0); }
}

export function readState(file, now) {
  return locked(file, id => {
    if (fs.statSync(file).size > limit * 2) throw new Error('State too large');
    const [wrapped, data, ...extra] = fs.readFileSync(file, 'ascii').split(':');
    if (!wrapped || !data || extra.length) throw new Error('Invalid state');
    const key = keyOperation('unwrap', id, Buffer.from(wrapped, 'base64'));
    let plain;
    try {
      plain = transform('open', 'bdd-state-v1/' + id, key, Buffer.from(data, 'base64'));
      const { expires, state } = JSON.parse(plain);
      if (!Number.isSafeInteger(expires)) throw new Error('Invalid expiry');
      if (expires <= (now ?? Date.now())) {
        fs.unlinkSync(file);
        return null;
      }
      return validate(state);
    } finally { key.fill(0); plain?.fill(0); }
  });
}

export function pruneStates() {
  const counts = { removed: 0, skipped: 0 };
  if (!fs.existsSync(directory())) return counts;
  for (const entry of fs.readdirSync(directory(), { withFileTypes: true })) {
    if (!entry.isFile() || !namePattern.test(entry.name)) continue;
    try {
      if (!readState(path.join(directory(), entry.name))) counts.removed++;
    } catch { counts.skipped++; }
  }
  return counts;
}

// Executed by Playwright, never return browser data to the CLI or its logs.
async function exchange(page, endpoint, save) {
  const context = page.context();
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    body: save ? JSON.stringify(await context.storageState()) : undefined,
  });
  if (!response.ok) throw new Error('State exchange failed');
  if (!save) await context.setStorageState(await response.json());
  return { status: 'ok' };
}

export async function transfer(run, state) {
  let captured;
  await withCredential(async request => {
    if (state) return state;
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) throw new Error('State too large');
      chunks.push(chunk);
    }
    captured = validate(JSON.parse(Buffer.concat(chunks)));
    return { status: 'ok' };
  }, async endpoint => {
    const code = '(page) => (' + exchange.toString() + ')(page,' + JSON.stringify(endpoint) + ',' + !state + ')';
    const result = await run('run-code', code);
    if (JSON.parse(result.result).status !== 'ok') throw new Error('State exchange failed');
  });
  return captured;
}

export async function loadState(file, run) {
  try {
    const state = readState(file);
    if (state) return await transfer(run, state);
  } catch {
    throw new Error('Cannot load encrypted login state. Verify the session and sign in again.');
  }
  throw new Error('Login state expired. Sign in again.');
}

/** 依共用 Git 目錄、前後端網址與帳號範圍計算登入狀態檔路徑。 */
function stateFile(values) {
  const labels = ['environment', 'tenant', 'role', 'account'].map(k => values[k]);
  if (labels.some(v => !v?.trim())) throw new Error('Missing scope');
  const [front, api] = [values.url, values.api].map(value => {
    const url = new URL(value);
    const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
    if (url.username || url.password || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
      throw new Error('Invalid URL');
    }
    return url;
  });
  const git = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: childEnvironment(),
  }).trim();
  const scope = [fs.realpathSync.native(git), front.origin, api.href, ...labels];
  return path.join(directory(), createHash('sha256').update(JSON.stringify(scope)).digest('hex') + '.bddstate');
}

export async function authStateCommand([action, ...args]) {
  try {
    if (action === 'prune' && !args.length) {
      const counts = pruneStates();
      console.log(JSON.stringify(counts));
      return counts.skipped ? 1 : 0;
    }
    if (!['save', 'load', 'path'].includes(action)) throw new Error('Invalid action');
    const keys = ['url', 'api', 'environment', 'tenant', 'role', 'account', 'session', 'cli-path'];
    const { values } = parseArgs({ args, options: Object.fromEntries(keys.map(k => [k, { type: 'string' }])) });
    const file = stateFile(values);
    if (action === 'path') {
      console.log(JSON.stringify({ file }));
      return 0;
    }
    const { runPlaywrightCli } = await import('./worktree-cli.mjs');
    const run = (...argv) => runPlaywrightCli(values.session, argv, { cliPath: values['cli-path'] });
    if (action === 'save') saveState(file, await transfer(run));
    else await loadState(file, run);
    console.log(JSON.stringify({ status: action === 'save' ? 'saved' : 'loaded' }));
    return 0;
  } catch {
    throw new Error('Encrypted login state unavailable. Check scope, Windows profile and Playwright session or sign in again.');
  }
}
