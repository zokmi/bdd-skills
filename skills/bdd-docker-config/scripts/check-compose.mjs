import { spawnSync } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { parseArgs } from 'node:util';

// Keep the fully interpolated document in memory. Compose diagnostics can also contain secrets.
const string = { type: 'string' };
const many = { ...string, multiple: true };
const port = value => /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 65535;

function check() {
  const { values: v } = parseArgs({ options: {
    file: { ...many, short: 'f' }, profile: many, 'env-file': many, 'project-directory': string,
    'project-name': { ...string, short: 'p' }, service: string, publish: many,
    internal: { type: 'boolean' }, 'compose-bin': string, upstream: many,
  } });
  if (!v.file?.length || !/^[a-zA-Z0-9._-]+$/.test(v.service ?? '') || !!v.publish === !!v.internal) {
    throw new Error('Specify -f, --service and either --publish IP:HOST:TARGET or --internal');
  }
  for (const spec of v.publish ?? []) {
    const [ip, host, target, ...extra] = spec.split(':');
    if (extra.length || !isIPv4(ip) || !ip.startsWith('127.') || !port(host) || !port(target)) {
      throw new Error('Expected an IPv4 loopback binding with two valid ports');
    }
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
  const run = spawnSync(v['compose-bin'] ?? 'docker', [...args, 'config', '--format', 'json'], {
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
  for (const input of v.upstream ?? []) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(https?:\/\/[^@?#\s]+)$/.exec(input);
    if (!match || service.environment?.[match[1]] !== match[2]) {
      throw new Error('Expected upstream NAME=http(s)://host[:port][/path] does not match the service environment');
    }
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
  console.log(JSON.stringify({ service: v.service, bindings: actual, check: 'compose-config' }));
}

try { check(); }
catch (error) {
  console.error(error.code?.startsWith('ERR_PARSE_ARGS') ? 'Invalid Compose check arguments' : error.message);
  process.exitCode = 2;
}
