import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compileWindowsTool } from './windows-compiler.mjs';

const run = promisify(execFile);
const source = fileURLToPath(new URL('./windows-host.cs', import.meta.url));
let compilation;

function host() {
  compilation ??= compileWindowsTool('windows-host', source, ['System.dll', 'System.Core.dll', 'System.Management.dll', 'System.Web.Extensions.dll']);
  return compilation;
}

async function hostJson(args) {
  const exe = await host();
  const { stdout } = await run(exe, args, { cwd: path.dirname(exe), windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(stdout);
}

export const listListeners = () => hostJson(['listeners']);
export const listProcesses = () => hostJson(['processes']);
export async function listProcessIdentities(pids) {
  const rows = [];
  // Keep each batch of decimal Windows PIDs below the native command-line limit.
  for (let start = 0; start < pids.length; start += 1024) {
    rows.push(...await hostJson(['identities', ...pids.slice(start, start + 1024).map(String)]));
  }
  return rows;
}
export const terminateTree = (pid, created) => hostJson(['terminate', String(pid), String(created)]);
export async function processNames(pids) {
  if (!pids.length) return new Map();
  const names = await hostJson(['names', ...new Set(pids.map(String))]);
  return new Map(names.map(({ pid, name }) => [pid, name]));
}

export async function withAllocationLocks(registryDir, commonDir, callback) {
  const exe = await host();
  const child = spawn(exe, ['lock', registryDir, commonDir], {
    cwd: path.dirname(exe), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let diagnostic = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
  const lines = createInterface({ input: child.stdout });
  // Close/EOF releases the two OS locks even if the Node process is interrupted.
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(diagnostic.trim() || 'Slot lock helper exited: ' + (code ?? signal)));
    });
  });
  const inputError = new Promise((_, reject) => child.stdin.on('error', reject));
  function readLine(expected) {
    return Promise.race([
      new Promise(resolve => lines.once('line', resolve)),
      closed.then(() => { throw new Error('Slot lock helper exited before ' + expected); }),
      inputError,
    ]);
  }
  async function expectLine(expected) {
    if (await readLine(expected) !== expected) throw new Error('Invalid slot lock helper response.');
  }
  async function readListeners() {
    const response = readLine('listeners');
    child.stdin.write('listeners\n');
    return JSON.parse(await response);
  }
  async function readNames(pids) {
    const response = readLine('names');
    child.stdin.write('names ' + pids.join(' ') + '\n');
    return new Map(JSON.parse(await response).map(({ pid, name }) => [pid, name]));
  }
  async function publish(changes) {
    // Delegate *both* writes to the process holding the OS locks. If it dies,
    // a delayed allocation callback cannot overwrite a subsequent owner's files.
    const ack = expectLine('published');
    child.stdin.write(JSON.stringify(changes) + '\n');
    await ack;
  }
  try {
    await expectLine('ready');
    return await callback(publish, readListeners, readNames);
  } finally {
    child.stdin.end();
    lines.close();
    await closed;
  }
}
