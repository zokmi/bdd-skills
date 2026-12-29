import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { allocateSlot, existingSlot, parsePorts } from './loopback-slot.mjs';
import { effectivePortMap } from './routing.mjs';
import { writeNewFile } from './write-new-file.mjs';

function existingFile(input, label, cwd) {
  if (input === undefined) return;
  const file = path.resolve(cwd, input);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error(label + ' must be an existing, nonempty file.');
  return file;
}

function containsPath(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

const singleOptions = {
  ports: { type: 'string', multiple: true }, 'output-dir': { type: 'string' },
  'reuse-endpoints': { type: 'string' },
  isolate: { type: 'boolean' }, 'keep-original-ports': { type: 'boolean' }, 'keep-port': { type: 'string', multiple: true },
  'storage-state': { type: 'string' }, 'cli-path': { type: 'string' }, manifest: { type: 'string' },
  brief: { type: 'boolean' },
};

function reuseEndpoints(file, cwd) {
  const source = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
  if (source?.status !== 'configuration-only' || !Array.isArray(source.ports) || !source.ports.length ||
      !Array.isArray(source.portMappings)) throw new Error('Expected a full prepare-worktree-cli endpoint manifest.');
  const mapping = effectivePortMap(source.portMappings);
  const originals = [...new Set(source.ports)];
  const effectivePorts = [...mapping.values()];
  if (!isDeepStrictEqual(originals, [...mapping.keys()]) || new Set(effectivePorts).size !== mapping.size ||
      !isDeepStrictEqual(source.effectivePorts, effectivePorts) ||
      !isDeepStrictEqual(source.preflight?.portMappings, source.portMappings) ||
      !isDeepStrictEqual(source.preflight.effectivePorts, effectivePorts)) throw new Error('Inconsistent source port mappings.');

  const portMappings = [];
  for (const [originalPort, effectivePort] of mapping) {
    if (originalPort !== effectivePort && (!source.preflight.isolated || mapping.has(effectivePort))) {
      throw new Error('Invalid fallback port in source manifest.');
    }
    portMappings.push({ originalPort, effectivePort });
  }
  const details = existingSlot(cwd, source.preflight);
  return { ports: source.ports, preflight: { ...details, occupied: null, portMappings, effectivePorts } };
}

/** 建立獨立設定。Windows 一律明確指定無頭模式，避免沿用個人瀏覽器偏好。 */
async function prepare(values, cwd) {
  const reuse = values['reuse-endpoints'];
  if (reuse !== undefined && (!reuse || values.ports || values.isolate || values['keep-original-ports'] || values['keep-port'])) {
    throw new Error('--reuse-endpoints needs a manifest without port allocation options (--ports, --isolate, --keep-port, --keep-original-ports).');
  }
  const requested = parsePorts(values.ports);
  if ((!reuse && !requested.length) || !values['output-dir']) throw new Error('Expected --ports or --reuse-endpoints and an --output-dir.');
  const state = existingFile(values['storage-state'], 'StorageState', cwd);
  const cliPath = existingFile(values['cli-path'], 'CliPath', cwd);
  const output = path.resolve(cwd, values['output-dir']);
  if (values.manifest === '') throw new Error('Expected a file path for --manifest.');
  const manifest = values.manifest && path.resolve(cwd, values.manifest);
  if (values.brief && !manifest) throw new Error('--brief requires --manifest.');
  if (manifest && fs.lstatSync(manifest, { throwIfNoEntry: false })) throw new Error('Manifest already exists: ' + manifest);
  // mkdir(output, recursive) creates output and its ancestors, but not an unrelated manifest directory.
  if (manifest) {
    if (containsPath(manifest, output)) throw new Error('Manifest file would be an output directory: ' + manifest);
    const parent = path.dirname(manifest);
    if (!containsPath(parent, output) &&
        !fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Manifest directory does not exist: ' + parent);
  }
  const existingOutput = fs.statSync(output, { throwIfNoEntry: false });
  if (existingOutput && !existingOutput.isDirectory()) throw new Error('Output must be a directory: ' + output);
  const endpointSource = reuse ? path.resolve(cwd, reuse) : undefined;
  const shared = endpointSource ? reuseEndpoints(endpointSource, cwd) : undefined;
  const ports = shared?.ports ?? requested;
  const preflight = shared?.preflight ?? await allocateSlot({
    cwd, ports, isolate: values.isolate, keepOriginalPorts: values['keep-original-ports'], keepPorts: values['keep-port'],
  });
  const isolationId = 'bdd-cli-' + randomUUID().replaceAll('-', '');
  const configPath = path.join(output, isolationId + '.json');
  const config = {
    browser: {
      browserName: 'chromium',
      isolated: true,
      launchOptions: { channel: 'chrome', ...(process.platform === 'win32' ? { headless:true } : {}),
        args: preflight.isolated ? [preflight.chromiumArg] : [] },
      contextOptions: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
    },
    outputDir: path.join(output, isolationId),
  };
  const status = 'configuration-only';
  const { isolated, ip, occupied, portMappings, effectivePorts } = preflight;
  const prepared = {
    isolationId, configPath, ports, portMappings, effectivePorts, preflight, status, endpointSource,
    verificationRequired: ['獨立 Playwright CLI 工作階段與瀏覽器', '前端及 API 的實際目標 IP、本輪有效埠與受測版本', '帳號、資料可見範圍與衝突寫入的隔離或順序'],
    ...(state ? { storageState: state } : {}),
    ...(cliPath ? { cliPath } : {}),
  };
  fs.mkdirSync(output, { recursive: true });
  const fd = fs.openSync(configPath, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(config, null, 2)); } finally { fs.closeSync(fd); }
    if (manifest) writeNewFile(manifest, JSON.stringify(prepared) + '\n', 0o600);
  } catch (error) {
    fs.unlinkSync(configPath);
    throw error;
  }
  return values.brief ? {
    manifest, isolationId, configPath, status, isolated, ip, occupied, portMappings, effectivePorts, endpointSource,
  } : prepared;
}

export async function prepareWorktreeCli(args) {
  const { values } = parseArgs({ args, options: { ...singleOptions, batch: { type: 'string' } } });
  if (values.batch === undefined) {
    console.log(JSON.stringify(await prepare(values, process.cwd())));
    return 0;
  }
  if (!values.batch || Object.keys(values).length !== 1) throw new Error('--batch requires one JSON file and no single-session options.');
  const file = path.resolve(values.batch);
  const requests = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
  if (!Array.isArray(requests) || !requests.length) throw new Error('Expected a nonempty array of { cwd, args } preparations.');
  const completed = [];
  for (const request of requests) {
    let cwd = null;
    try {
      if (!request || typeof request.cwd !== 'string' || !request.cwd.trim() || !Array.isArray(request.args) ||
          !request.args.every(arg => typeof arg === 'string')) throw new Error('Expected a preparation with cwd and an args array.');
      cwd = path.resolve(path.dirname(file), request.cwd);
      const { values } = parseArgs({ args: request.args, options: singleOptions });
      completed.push(await prepare(values, cwd));
    } catch (error) {
      const item = completed.length + 1;
      console.log(JSON.stringify({ completed, failed: { item, cwd, error: error.message }, remaining: requests.length - item }));
      return 2;
    }
  }
  console.log(JSON.stringify({ completed }));
  return 0;
}
