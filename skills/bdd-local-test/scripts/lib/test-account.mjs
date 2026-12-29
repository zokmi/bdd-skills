import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { childEnvironment } from './child-environment.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execute = promisify(execFile);
const vaultScript = fileURLToPath(new URL('./test-account-vault.ps1', import.meta.url));
const scopeOptions = ['environment', 'tenant', 'role', 'account'];
const formOptions = ['session', 'username-selector', 'password-selector', 'submit-selector'];

export function credentialTarget(scope) {
  const hash = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  return 'bdd-skills/test-account/v1/' + hash;
}

export async function withCredential(read, use) {
  const ticket = '/' + randomBytes(32).toString('hex');
  let redeemed = false;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (redeemed || req.method !== 'POST' || req.url !== ticket || req.headers.origin) {
      res.writeHead(404).end();
      return;
    }
    redeemed = true;
    try {
      const credential = await read(req);
      if (!credential) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(credential));
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    return await use('http://127.0.0.1:' + server.address().port + ticket);
  } finally {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}

async function submitLogin(page, options, endpoint) {
  if (page.url() !== options.url) return { status: 'wrong-page' };
  const timeout = 5000;
  let username;
  let password;
  let submit;
  let filled = false;
  let submitted = false;
  try {
    // Element handles keep all operations on the confirmed document across navigations.
    const selectors = [options.usernameSelector, options.passwordSelector, options.submitSelector];
    [username, password, submit] = await Promise.all(selectors.map(async selector => {
      try { return await page.locator(selector).elementHandle({ timeout }); }
      catch { return null; }
    }));
    if (!username || !password || !submit) return { status: 'login-error' };
    const valid = await submit.evaluate((button, args) => {
      const { user, pass, url } = args;
      if (location.href !== url || ![user, pass, button].every(element => element.isConnected)) return false;
      if (user === pass || pass.type !== 'password' || !['text', 'email', 'tel'].includes(user.type)) return false;
      if (user.form !== pass.form || pass.form !== button.form) return false;
      if (!button.form) return true;
      const action = button.getAttribute('formaction') ?? button.form.action;
      const method = button.getAttribute('formmethod') ?? button.form.method;
      return new URL(action, location.href).origin === location.origin && method.toLowerCase() === 'post';
    }, { user: username, pass: password, url: options.url });
    if (!valid) return { status: 'invalid-form' };

    const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (response.status === 404) return { status: 'missing' };
    if (!response.ok) return { status: 'vault-error' };
    const credential = await response.json();
    if (!credential || typeof credential.username !== 'string' || !credential.username ||
        typeof credential.password !== 'string' || !credential.password) return { status: 'vault-error' };
    if (page.url() !== options.url) return { status: 'wrong-page' };
    filled = true;
    await username.fill(credential.username, { timeout });
    await password.fill(credential.password, { timeout });
    await submit.click({ timeout });
    submitted = true;
    return { status: 'submitted' };
  } catch {
    return { status: 'login-error' };
  } finally {
    if (filled && !submitted) {
      for (const field of [username, password].filter(Boolean)) {
        await field.fill('', { timeout }).catch(() => {});
      }
    }
    await Promise.all([username, password, submit].filter(Boolean).map(handle => handle.dispose().catch(() => {})));
  }
}

export function loginCode(options, endpoint) {
  return '(page) => (' + submitLogin.toString() + ')(page, ' + JSON.stringify(options) + ', ' + JSON.stringify(endpoint) + ')';
}

function parseAccountArgs([action, ...args]) {
  if (!['save', 'forget', 'login'].includes(action)) throw new Error('Expected test-account save, forget, or login.');
  const required = ['url', ...scopeOptions, ...(action === 'login' ? formOptions : [])];
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: Object.fromEntries([...required, ...(action === 'login' ? ['cli-path'] : [])]
        .map(key => [key, { type: 'string' }])),
    }));
  } catch {
    throw new Error('Invalid test-account options. Supply only the documented flags.');
  }
  for (const key of required) {
    if (!values[key]?.trim()) throw new Error('Missing --' + key + '.');
  }
  const url = URL.canParse(values.url) ? new URL(values.url) : null;
  const loopback = url && (['localhost', '[::1]'].includes(url.hostname) || /^127\.(?:\d+\.){2}\d+$/.test(url.hostname));
  if (!url || url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('--url must be an HTTPS login URL or a loopback HTTP login URL, without embedded credentials.');
  }
  return { action, url, values };
}

/** 管理測試帳號，僅儲存時需透過原有終端機安全輸入帳密。 */
export async function testAccountCommand(args) {
  const { action, url, values } = parseAccountArgs(args);
  if (process.platform !== 'win32') throw new Error('Test-account storage requires Windows Credential Manager.');
  if (action === 'save' && !process.stdin.isTTY) throw new Error('Run test-account save in an interactive terminal.');
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: childEnvironment(),
  }).trim();
  const target = credentialTarget([realpathSync.native(common), url.origin, ...scopeOptions.map(key => values[key])]);
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const vaultArgs = operation => ['-NoProfile', '-File', vaultScript, operation, target, process.execPath];

  if (action !== 'login') {
    const result = spawnSync(powershell, vaultArgs(action), {
      stdio: 'inherit', windowsHide: action !== 'save', env: childEnvironment(),
    });
    if (result.status !== 0) throw new Error('Windows Credential Manager operation failed.');
    console.log(JSON.stringify({ status: action === 'save' ? 'saved' : 'forgotten' }));
    return 0;
  }

  const { runPlaywrightCli } = await import('./worktree-cli.mjs');
  const read = async () => {
    const { stdout } = await execute(powershell, ['-NonInteractive', ...vaultArgs('read')], {
      windowsHide: true, encoding: 'utf8', timeout: 25000, env: childEnvironment(),
    });
    return JSON.parse(stdout);
  };
  const status = await withCredential(read, async endpoint => {
    const options = {
      url: url.href, usernameSelector: values['username-selector'],
      passwordSelector: values['password-selector'], submitSelector: values['submit-selector'],
    };
    try {
      const result = await runPlaywrightCli(values.session, ['run-code', loginCode(options, endpoint)], { cliPath: values['cli-path'] });
      return JSON.parse(result.result).status;
    } catch {
      return 'login-error';
    }
  });
  const known = ['submitted', 'wrong-page', 'invalid-form', 'missing', 'vault-error', 'login-error'];
  console.log(JSON.stringify({ status: known.includes(status) ? status : 'login-error' }));
  return status === 'submitted' ? 0 : 1;
}
