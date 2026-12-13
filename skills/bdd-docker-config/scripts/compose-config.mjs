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
    'project-name': { ...string, short: 'p' }, service: many, publish: many,
    internal: { type: 'boolean' }, dependencies: { type: 'boolean' }, 'startup-order': { type: 'boolean' }, 'pending-only': { type: 'boolean' }, 'ready-service': many, 'completed-service': many, 'wait-conditions': { type: 'boolean' }, 'compose-bin': string, upstream: many, volume: many, 'volume-ro': many, 'volume-rw': many, image: many, 'expect-project': string,
  } });
  const single = new Set();
  for (const { name } of tokens) {
    if (['file', 'service', 'ready-service', 'completed-service', 'internal', 'profile', 'env-file', 'publish', 'upstream', 'volume', 'volume-ro', 'volume-rw', 'image'].includes(name)) continue;
    if (single.has(name)) throw new Error('Repeated Compose option: --' + name);
    single.add(name);
  }
  if (v['compose-bin'] !== undefined && !v['compose-bin'].trim()) throw new Error('Missing Compose executable');
  if (!v.file?.length || !v.service?.length) throw new Error('Specify -f and --service');
  const pendingOnly = v['pending-only'];
  if (pendingOnly && !v['startup-order']) throw new Error('--pending-only requires --startup-order');
  const ready = new Set(v['ready-service']);
  const completed = new Set(v['completed-service']);
  for (const id of completed) {
    if (!v['startup-order'] || !id.trim() || ready.has(id) || v.service.includes(id)) {
      throw new Error('--completed-service requires --startup-order and a separate completed dependency');
    }
  }
  if (ready.size && (!v['startup-order'] || v['ready-service'].some(id => !id.trim()))) {
    throw new Error('--ready-service requires --startup-order and a service name');
  }
  const groups = v.service.map(service => ({ service }));
  if (new Set(v.service).size !== groups.length) throw new Error('Repeated service');
  let current = groups.length === 1 ? groups[0] : undefined;
  let index = 0;
  for (const { name, value } of tokens) {
    if (name === 'service') current = groups[index++];
    if (!['internal', 'publish', 'upstream', 'volume', 'volume-ro', 'volume-rw', 'image'].includes(name)) continue;
    if (!current) throw new Error('Place --service before its options in batch mode');
    if (name === 'image') {
      if (current.image !== undefined || !value || /[\s\x00-\x1f]/.test(value)) throw new Error('Invalid or repeated image');
      current.image = value;
    } else if (name === 'internal') {
      if (current.internal) throw new Error('Repeated --internal');
      current.internal = true;
    } else (current[name] ??= []).push(value);
  }
  const project = v['expect-project'];
  if (project !== undefined && (!/^[a-z0-9][a-z0-9_-]*$/.test(project) ||
      (v['project-name'] !== undefined && project !== v['project-name']))) {
    throw new Error('Invalid or conflicting expected project name');
  }
  const endpoints = new Set();
  for (const group of groups) group.upstreams = validate(group, endpoints);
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
    windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error || run.status !== 0) {
    throw new Error('Compose config failed (' + (run.error?.code ?? run.signal ?? run.status) +
      '). Check Docker Compose and run config --quiet locally with the same files and profiles.');
  }
  let config;
  try {
    const json = typeof run.stdout === 'string' ? run.stdout : new TextDecoder('utf8', { fatal: true }).decode(run.stdout);
    config = JSON.parse(json);
  }
  catch { throw new Error('Compose did not return JSON'); }
  if (!record(config?.services)) throw new Error('Invalid Compose services map');
  if (project !== undefined && config.name !== project) throw new Error('Unexpected Compose project');
  const named = new Map();
  function reserveName(id) {
    const name = config.services[id]?.container_name;
    if (name === undefined) return;
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('Invalid container name for ' + id);
    if (named.has(name)) throw new Error('Container name collision between ' + named.get(name) + ' and ' + id);
    named.set(name, id);
  }
  const results = groups.map(group => {
    try { reserveName(group.service); return inspect(config, group); }
    catch (error) {
      if (groups.length === 1) throw error;
      throw new Error(group.service + ': ' + error.message);
    }
  });
  if (v.dependencies || v['startup-order'] || v['wait-conditions']) {
    const waitConditions = v['wait-conditions'] ? [] : null;
    const graph = v['startup-order'] && new Map();
    const checkedHealth = new Set();
    const queue = new Set(v.service);
    const additional = [];
    for (const id of queue) {
      if (graph) graph.set(id, new Set());
      const waits = waitConditions && new Map();
      for (const [dependency, optional, condition] of dependencies(config.services[id], id)) {
        if (!Object.hasOwn(config.services, dependency)) {
          if (optional) continue;
          throw new Error('Missing required dependency of ' + id);
        }
        if (!/^[a-zA-Z0-9._-]+$/.test(dependency) || !record(config.services[dependency])) {
          throw new Error('Invalid dependency of ' + id);
        }
        if (completed.has(dependency) && condition !== 'service_completed_successfully') {
          throw new Error('Completion cannot replace a running dependency for ' + dependency);
        }
        if (condition === 'service_completed_successfully' && ready.has(dependency)) {
          throw new Error('Readiness cannot replace successful completion for ' + dependency);
        }
        if (condition === 'service_healthy' && !checkedHealth.has(dependency)) {
          const health = config.services[dependency].healthcheck;
          // No explicit check may mean one inherited from the image.
          if (health !== undefined && (!record(health) || health.disable === true ||
              (health.disable !== undefined && typeof health.disable !== 'boolean') ||
              (health.test !== undefined && (!Array.isArray(health.test) ||
                !['CMD', 'CMD-SHELL'].includes(health.test[0]) || typeof health.test[1] !== 'string' || !health.test[1].trim() ||
                health.test.some(arg => typeof arg !== 'string') || (health.test[0] === 'CMD-SHELL' && health.test.length !== 2))))) {
            throw new Error(id + ': invalid or disabled healthcheck on ' + dependency);
          }
          checkedHealth.add(dependency);
        }
        if (waits) {
          const prior = waits.get(dependency);
          // A required namespace or volume reference strengthens an optional edge.
          if (prior) prior.optional &&= optional;
          else waits.set(dependency, { service: id, dependency, condition: condition ?? 'service_started', optional });
        }
        if (graph) graph.get(id).add(dependency);
        if (queue.has(dependency)) continue;
        queue.add(dependency);
        additional.push(dependency);
      }
      if (waits) for (const wait of waits.values()) waitConditions.push(wait);
    }
    for (const id of additional) {
      reserveName(id);
      const service = config.services[id];
      if (service.network_mode === 'host') throw new Error(id + ': dependency uses host networking');
      for (const binding of bindings(service, id)) {
        const endpoint = binding.slice(0, binding.lastIndexOf(':'));
        if (endpoints.has(endpoint)) throw new Error(id + ': conflicting dependency endpoint');
        endpoints.add(endpoint);
      }
    }
    let pending;
    if (ready.size || completed.size) {
      for (const id of completed) if (!queue.has(id)) throw new Error('Completed service outside requested graph');
      for (const id of ready) if (!queue.has(id)) throw new Error('Ready service outside requested graph');
      // Traverse from requested roots, stopping only at verified reuse boundaries.
      const remaining = new Map();
      const needed = new Set(v.service);
      for (const id of needed) {
        if (ready.has(id)) continue;
        const deps = new Set();
        for (const dep of graph.get(id)) {
          if (ready.has(dep) || completed.has(dep)) continue;
          deps.add(dep);
          needed.add(dep);
        }
        remaining.set(id, deps);
      }
      if (pendingOnly && waitConditions) {
        let count = 0;
        for (const row of waitConditions) {
          if (remaining.has(row.service) && remaining.has(row.dependency)) waitConditions[count++] = row;
        }
        waitConditions.length = count;
      }
      pending = { reused: [...ready], ...(completed.size && { completed: [...completed] }), pendingOrder: startupOrder(remaining) };
    }
    const order = graph && startupOrder(graph, !pendingOnly || !pending);
    const waits = waitConditions && { waitConditions };
    if (pendingOnly) return { pendingOrder: pending?.pendingOrder ?? order, ...waits };
    return { services: results, additional, ...pending, ...waits, ...(graph && { startupOrder: order }) };
  }
  return groups.length === 1 ? results[0] : results;
}

function startupOrder(graph, collect = true) {
  const consumers = new Map();
  let ready = [];
  for (const [id, deps] of graph) {
    if (!deps.size) ready.push(id);
    for (const dep of deps) {
      if (!consumers.has(dep)) consumers.set(dep, []);
      consumers.get(dep).push(id);
    }
  }
  const layers = [];
  while (ready.length) {
    if (collect) layers.push(ready);
    const next = [];
    for (const id of ready) {
      graph.delete(id);
      for (const service of consumers.get(id) ?? []) {
        const deps = graph.get(service);
        deps.delete(id);
        if (!deps.size) next.push(service);
      }
    }
    ready = next;
  }
  if (graph.size) throw new Error('Dependency cycle blocks ' + graph.keys().next().value);
  return layers;
}

// Include references even when the renderer does not synthesize depends_on.
function* dependencies(service, id) {
  if (service.depends_on !== undefined) {
    if (!record(service.depends_on)) throw new Error('Invalid depends_on for ' + id);
    for (const [name, options] of Object.entries(service.depends_on)) {
      if (!record(options) || (options.required !== undefined && typeof options.required !== 'boolean')) {
        throw new Error('Invalid dependency options for ' + id);
      }
      if (options.condition !== undefined && !['service_started', 'service_healthy', 'service_completed_successfully'].includes(options.condition)) {
        throw new Error('Invalid dependency condition for ' + id);
      }
      yield [name, options.required === false, options.condition];
    }
  }
  for (const field of ['network_mode', 'ipc', 'pid']) {
    const value = service[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error('Invalid ' + field + ' for ' + id);
    if (value.startsWith('service:')) yield [value.slice(8), false];
  }
  for (const field of ['links', 'volumes_from']) {
    const values = service[field];
    if (values === undefined) continue;
    if (!Array.isArray(values)) throw new Error('Invalid ' + field + ' for ' + id);
    for (const value of values) {
      if (typeof value !== 'string') throw new Error('Invalid ' + field + ' for ' + id);
      if (field === 'volumes_from' && value.startsWith('container:')) continue;
      yield [value.split(':', 1)[0], false];
    }
  }
}

function validate(v, endpoints) {
  if (!/^[a-zA-Z0-9._-]+$/.test(v.service ?? '') || !!v.publish === !!v.internal) {
    throw new Error('Specify -f, --service and either --publish IP:HOST:TARGET or --internal');
  }
  for (const spec of v.publish ?? []) {
    const [ip, host, target, ...extra] = spec.split(':');
    if (extra.length || !isIPv4(ip) || !ip.startsWith('127.') || !port(host) || !port(target)) {
      throw new Error('Expected an IPv4 loopback binding with two valid ports');
    }
    const endpoint = ip + ':' + host;
    if (endpoints.has(endpoint)) throw new Error('Repeated host endpoint');
    endpoints.add(endpoint);
  }
  const mounts = new Map();
  for (const [option, readOnly] of [['volume', undefined], ['volume-ro', true], ['volume-rw', false]]) {
    for (const input of v[option] ?? []) {
      const match = /^([a-zA-Z0-9][a-zA-Z0-9_.-]*)=(\/[^\x00-\x1f]*)$/.exec(input);
      if (!match) throw new Error('Expected --volume NAME=/container/path');
      const [, volume, target] = match;
      if (mounts.has(target)) throw new Error('Repeated volume target');
      mounts.set(target, { volume, readOnly });
    }
  }
  v.mounts = mounts;
  const upstreams = new Map();
  for (const input of v.upstream ?? []) {
    const split = input.indexOf('=');
    const name = input.slice(0, split), value = input.slice(split + 1);
    if (split < 1 || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || !/^https?:\/\//.test(value) ||
        /[@?#\s\\]/.test(value) || !URL.canParse(value)) throw new Error('Invalid upstream URL or name');
    if (upstreams.has(name) && upstreams.get(name) !== value) throw new Error('Conflicting upstream values');
    upstreams.set(name, value);
  }
  return upstreams;
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function inspect(config, v) {
  const service = Object.hasOwn(config.services, v.service) && config.services[v.service];
  if (!service) throw new Error('Service missing from effective Compose configuration. Check files and profiles.');
  if (!record(service) || (service.ports !== undefined && !Array.isArray(service.ports)) ||
      (service.network_mode !== undefined && typeof service.network_mode !== 'string')) {
    throw new Error('Invalid Compose service or port list');
  }
  if (v.image !== undefined && service.image !== v.image) throw new Error('Unexpected Compose image');
  if (v.mounts.size) {
    if (!Array.isArray(service.volumes) || !record(config.volumes)) throw new Error('Missing named volumes');
    const seen = new Set();
    for (const mount of service.volumes) {
      if (!v.mounts.has(mount?.target)) continue;
      const { target, source, type } = mount;
      const { volume, readOnly } = v.mounts.get(target);
      if (readOnly !== undefined && (mount.read_only === undefined ? false : mount.read_only) !== readOnly) {
        throw new Error('Unexpected volume access mode');
      }
      if (seen.has(target) || type !== 'volume' || typeof source !== 'string' ||
          !Object.hasOwn(config.volumes, source) || config.volumes[source]?.name !== volume) {
        throw new Error('Named volume differs from expected storage');
      }
      seen.add(target);
    }
    if (seen.size !== v.mounts.size) throw new Error('Missing requested volume target');
  }
  if (v.publish && service.network_mode === 'none') throw new Error('Cannot publish from a disconnected service');
  if (v.upstreams.size && !record(service.environment)) throw new Error('Missing upstream environment');
  for (const [name, value] of v.upstreams) {
    if (service.environment?.[name] !== value) throw new Error('Expected upstream does not match the service environment');
  }
  if (service.network_mode === 'host' || service.network_mode?.match(/^(container|service):/)) {
    throw new Error('Shared network namespace requires separate route verification');
  }
  const actual = bindings(service, v.service).sort();
  const expected = (v.publish ?? []).sort();
  if (actual.length !== expected.length || actual.some((entry, i) => entry !== expected[i])) {
    throw new Error('Published ports differ from the requested loopback bindings. Check merged ports and overrides.');
  }
  return { service: v.service, bindings: actual, check: 'compose-config' };
}

function bindings(service, id) {
  const scale = service.scale, replicas = service.deploy?.replicas;
  if (scale !== undefined && replicas !== undefined && scale !== replicas) throw new Error(id + ': conflicting replica counts');
  const count = scale !== undefined ? scale : replicas === undefined ? 1 : replicas;
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(id + ': no valid active replica count');
  if (count > 1 && service.container_name) throw new Error(id + ': multiple replicas share a container name');
  if (service.ports === undefined) return [];
  if (!Array.isArray(service.ports)) throw new Error(id + ': invalid port list');
  if (service.ports.length && count > 1) throw new Error(id + ': multiple replicas share a fixed port');
  if (service.ports.length && /^(none$|service:|container:)/.test(service.network_mode)) {
    throw new Error(id + ': cannot publish from this network mode');
  }
  return service.ports.map(p => {
    if (!record(p) || typeof p.host_ip !== 'string' || !isIPv4(p.host_ip) || !p.host_ip.startsWith('127.') ||
        ![p.published, p.target].every(n => ['string', 'number'].includes(typeof n) && port(n))) {
      throw new Error('Published ports must be explicit IPv4 loopback bindings for ' + id);
    }
    if ((p.protocol ?? 'tcp') !== 'tcp') throw new Error('Unexpected non-TCP port for ' + id);
    return [p.host_ip, p.published, p.target].join(':');
  });
}
