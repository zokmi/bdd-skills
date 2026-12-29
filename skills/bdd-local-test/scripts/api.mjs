import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertSlotIp, effectivePortMap } from './lib/routing.mjs';
import { assertRoleName, assertEvidenceName, resolveApiUrl, extractToken, isValidToken, assertNoCredentials } from './lib/api-helpers.mjs';

function writeNewFile(file, text, mode, destination) {
  const fd = fs.openSync(file, 'wx', mode);
  let owned;
  function stillOwned() {
    const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return current?.isFile() && current.dev === owned.dev && current.ino === owned.ino;
  }
  try {
    try { fs.writeFileSync(fd, text); }
    finally {
      try { owned = fs.fstatSync(fd, { bigint: true }); }
      finally { fs.closeSync(fd); }
    }
    if (!stillOwned()) throw new Error('Output was replaced during the write: ' + file);
    if (destination) fs.renameSync(file, destination);
  } catch (error) {
    if (owned?.ino && stillOwned()) fs.unlinkSync(file);
    throw error;
  }
}

/** 建立指定 slot 的用戶端，所有 HTTPS 連線均驗證憑證與主機身分。 */
function createApi({ ip, ports = {}, portMappings = [], login: profiles = {}, tokenDir, evidenceDir, timeoutMs = 30000 }) {
  assertSlotIp(ip);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new Error('Invalid API timeoutMs');
  }
  const effective = effectivePortMap(portMappings);
  const poolOptions = { keepAlive: true, maxFreeSockets: 2 };
  let httpAgent, httpsAgent;
  let cache;
  function cacheDir() {
    if (cache) return cache;
    const temp = fs.realpathSync(os.tmpdir());
    if (!tokenDir) return cache = fs.mkdtempSync(path.join(temp, 'bdd-api-'));
    const real = fs.realpathSync(tokenDir);
    const relative = path.relative(temp, real);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        !fs.statSync(real).isDirectory()) {
      throw new Error('tokenDir must be a private subdirectory of the system temp directory');
    }
    return cache = real;
  }

  function tokenName(role) {
    assertRoleName(role);
    if (role === 'none') throw new Error('Role none is reserved for anonymous calls');
    return role + '.json';
  }

  function token(role) {
    if (role === undefined || role === null || role === 'none') return null;
    const name = tokenName(role);
    if (!cache && !tokenDir) return null;
    const file = path.join(cacheDir(), name);
    try {
      if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular token file');
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))?.token;
      if (!isValidToken(value)) throw new Error('Invalid token in role cache');
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function saveToken(role, value) {
    if (!isValidToken(value)) throw new Error('Invalid token');
    const name = tokenName(role);
    const dir = cacheDir();
    writeNewFile(path.join(dir, randomUUID() + '.tmp'), JSON.stringify({ token: value }), 0o600, path.join(dir, name));
  }

  async function call(role, method, address, body, extraHeaders = {}) {
    const target = resolveApiUrl(address, ip, ports, effective);
    const auth = token(role);
    const headers = { ...extraHeaders };
    for (const name of Object.keys(headers)) {
      if (auth && name.toLowerCase() === 'authorization') delete headers[name];
    }
    if (auth) headers.Authorization = 'Bearer ' + auth;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const start = Date.now();
    const secure = target.protocol === 'https:';
    const reqFn = secure ? https.request : http.request;
    const agent = secure ? httpsAgent ??= new https.Agent({ ...poolOptions, rejectUnauthorized: true })
      : httpAgent ??= new http.Agent(poolOptions);
    const { status, raw } = await new Promise((resolve, reject) => {
      const request = reqFn(target, { method, headers, agent }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve({
          status: response.statusCode,
          raw: chunks.length > 1 ? Buffer.concat(chunks).toString('utf8') : chunks[0]?.toString('utf8') ?? '',
        }));
      });
      const timer = setTimeout(() => request.destroy(new Error('API request timed out after ' + timeoutMs + 'ms')), timeoutMs);
      timer.unref();
      request.once('close', () => clearTimeout(timer));
      request.on('error', reject);
      request.end(payload);
    });
    let parsed = raw;
    if (/^[\t\n\r ]*(?:[[{"0-9-]|true|false|null)/.test(raw)) {
      try { parsed = JSON.parse(raw); } catch { /* Keep non-JSON response text. */ }
    }
    return { status, ms: Date.now() - start, body: parsed, raw };
  }

  async function login(role, profile, credentials = {}) {
    const name = tokenName(role);
    if (!Object.hasOwn(profiles, profile)) throw new Error('Unknown login profile');
    const { endpoint, fields, env = {}, tokenPath } = profiles[profile];
    const payload = Object.fromEntries(Object.entries(fields).map(([name, key]) => {
      const value = credentials[key] ?? (Object.hasOwn(env, key) ? process.env[env[key]] : undefined);
      if (typeof value !== 'string' || !value) throw new Error('Missing credential input: ' + key);
      return [name, value];
    }));
    if (cache || tokenDir) fs.rmSync(path.join(cacheDir(), name), { force: true });
    const result = await call('none', 'POST', endpoint, payload);
    const value = result.status >= 200 && result.status < 300 && extractToken(result.body, tokenPath);
    if (value) saveToken(role, value);
    return { status: result.status, ok: Boolean(value) };
  }

  function saveEvidence(file, value) {
    if (!evidenceDir) throw new Error('Missing evidenceDir');
    assertEvidenceName(file);
    const text = assertNoCredentials(value);
    fs.mkdirSync(evidenceDir, { recursive: true });
    const output = path.resolve(evidenceDir, file);
    writeNewFile(output, text, 0o666);
    return output;
  }

  function closeConnections() {
    httpAgent?.destroy();
    httpsAgent?.destroy();
  }

  return { call, token, saveToken, login, saveEvidence, closeConnections, get tokenDir() { return cacheDir(); } };
}

export { createApi };
