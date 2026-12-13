import { spawnSync } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { parseArgs } from 'node:util';

// Keep the fully interpolated document in memory. Compose diagnostics can also contain secrets.
const string = { type: 'string' };
const many = { ...string, multiple: true };
const port = value => /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535;

export function check(argsIn, runCompose = spawnSync) {
  const { values: v, tokens } = parseArgs({ args: argsIn, tokens: true, options: {
    file: { ...many, short: 'f' }, profile: many, 'env-file': many, 'project-directory': string,
    'project-name': { ...string, short: 'p' }, service: string, publish: many,
    internal: { type: 'boolean' }, 'compose-bin': string, upstream: many,
  } });
  const single = new Set();
  for (const { name } of tokens) {
    if (['file', 'profile', 'env-file', 'publish', 'upstream'].includes(name)) continue;
    if (single.has(name)) throw new Error('Repeated Compose option: --' + name);
    single.add(name);
  }
  if (v['compose-bin'] !== undefined && !v['compose-bin'].trim()) throw new Error('Missing Compose executable');
  if (!v.file?.length || !/^[a-zA-Z0-9._-]+$/.test(v.service ?? '') || !!v.publish === !!v.internal) {
    throw new Error('Specify -f, --service and either --publish IP:HOST:TARGET or --internal');
  }
  const endpoints = new Set();
  for (const spec of v.publish ?? []) {
    const [ip, host, target, ...extra] = spec.split(':');
    if (extra.length || !isIPv4(ip) || !ip.startsWith('127.') || !port(host) || !port(target)) {
      throw new Error('Expected an IPv4 loopback binding with two valid ports');
    }
    const endpoint = ip + ':' + host;
    if (endpoints.has(endpoint)) throw new Error('Repeated host endpoint');
    endpoints.add(endpoint);
  }
  const upstreams = new Map();
  for (const input of v.upstream ?? []) {
    const split = input.indexOf('=');
    const name = input.slice(0, split), value = input.slice(split + 1);
    if (split < 1 || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || !/^https?:\/\//.test(value) ||
        /[@?#\s\\]/.test(value) || !URL.canParse(value)) throw new Error('Invalid upstream URL or name');
    if (upstreams.has(name) && upstreams.get(name) !== value) throw new Error('Conflicting upstream values');
    upstreams.set(name, value);
  }
  const args = v['compose-bin'] ? [] : ['compose'];
  for (const key of ['project-directory', 'project-name', 'env-file', 'file', 'profile']) {
    for (const value of [v[key]].flat()) {
      if (value !== undefined) {
        if (!value.trim() || value === '-') throw new Error('Expected an explicit Compose input');
        args.push('--' + key + '=' + value);
      }
    }
  }
  const run = runCompose(v['compose-bin'] ?? 'docker', [...args, 'config', '--format', 'json'], {
    encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error || run.status !== 0) {
    throw new Error('Compose config failed (' + (run.error?.code ?? run.signal ?? run.status) +
      '). Check Docker Compose and run config --quiet locally with the same files and profiles.');
  }
  let config;
  try { config = JSON.parse(run.stdout); }
  catch { throw new Error('Compose did not return JSON'); }
  const service = Object.hasOwn(config?.services ?? {}, v.service) && config.services[v.service];
  if (!service) throw new Error('Service missing from effective Compose configuration. Check files and profiles.');
  for (const [name, value] of upstreams) {
    if (service.environment?.[name] !== value) throw new Error('Expected upstream does not match the service environment');
  }
  if (service.network_mode === 'host' || service.network_mode?.match(/^(container|service):/)) {
    throw new Error('Shared network namespace requires separate route verification');
  }
  const actual = (service.ports ?? []).map(p => {
    if ((p.protocol ?? 'tcp') !== 'tcp') throw new Error('Unexpected non-TCP port');
    return [p.host_ip, p.published, p.target].join(':');
  }).sort();
  if (JSON.stringify(actual) !== JSON.stringify((v.publish ?? []).sort())) {
    throw new Error('Published ports differ from the requested loopback bindings. Check merged ports and overrides.');
  }
  return { service: v.service, bindings: actual, check: 'compose-config' };
}
