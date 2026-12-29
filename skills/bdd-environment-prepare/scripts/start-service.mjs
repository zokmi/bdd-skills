import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { checkPort, listening } from './port-release.mjs';
import { delimiter, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { readiness, waitForCpu } from './readiness.mjs';
import { nativeProbeArgs, nativeWakeup } from './native-probe.mjs';
import { angularProbe, template } from './angular-probe.mjs';
import { check } from '../../bdd-docker-config/scripts/compose-config.mjs';
import { loadKitConfig } from '../../bdd-local-test/scripts/lib/kit-config.mjs';
import { selectMode } from './select-mode.mjs';
import { checkPrewarmPolicy } from './prewarm-queue.mjs';
import { childEnvironment } from '../../bdd-local-test/scripts/lib/child-environment.mjs';

const windows = process.platform === 'win32';

/** 只回報程序失敗原因，避免將服務輸出寫入錯誤訊息。 */
function failure(result) {
  return result.error?.code ?? result.signal ?? 'exit ' + result.status;
}

/** 在本次服務目錄與 PATH 尋找可執行檔。 */
function executable(name, cwd) {
  const dirs = /[\\/]/.test(name) ? ['.'] : (process.env.PATH ?? '').split(delimiter);
  return dirs.some(dir => ['', ...(windows ? ['.exe'] : [])].some(ext => {
    const file = statSync(resolve(cwd, dir, name + ext), { throwIfNoEntry: false });
    return file?.isFile() && (windows || (file.mode & 0o111));
  }));
}

/** 檢查同源 HTTP 端點，主端點另須比對內容並統計失敗原因。 */
async function probe(url, remaining, expected, failures) {
  const primary = expected !== undefined;
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(Math.min(primary ? 5000 : 20000, remaining)) });
    if (!response.ok) {
      if (failures) failures.http++;
      await response.body?.cancel();
      return;
    }
    if (!primary) { await response.arrayBuffer(); return { status: response.status }; }
    return { status: response.status, matches: (await response.text()).includes(expected) };
  } catch (error) {
    if (failures) {
      if (error.name === 'TimeoutError') failures.timeout++;
      else if (error.cause?.code === 'ECONNREFUSED') failures.refused++;
      else failures.other++;
    }
  }
}

/** 舊版試驗站授權僅交給同安裝目錄的指定服務，不開放包裝指令或額外引數。 */
function legacyPilotGrants(argv) {
  const grants = {};
  if (argv.length === 2 && argv[0] === process.execPath &&
      argv[1] === resolve(import.meta.dirname, '../../../tools/dailytask-pilot/service.mjs')) {
    for (const key of ['DT_PILOT_GRANT', 'DT_PILOT_NEXT_GRANT']) {
      if (process.env[key] !== undefined) grants[key] = process.env[key];
    }
  }
  return grants;
}

/** 依本次選項借用或啟動服務。預熱只交給本次新建的原生程序，首輪識別核對失敗仍須清理。 */
export async function startService(v, verifyFirst) {
  const begin = Date.now();
  const policy = v['prewarm-policy'];
  checkPrewarmPolicy(policy, !!v.prewarm);
  const cwd = resolve(v.dir ?? '.');
  // 同程序後續步驟仍需權杖，僅從服務與管理工具的環境副本移除。
  const env = childEnvironment();
  const childOptions = { cwd, windowsHide: true, env };
  /** 在服務目錄執行引擎與釋放指令，沿用隔離後的環境。 */
  function run(command, args, options = {}) {
    return spawnSync(command, args, { encoding: 'utf8', timeout: 90000, ...options, ...childOptions });
  }
  const url = new URL(v.url);
  const { hostname: host, port } = url;
  const timeout = Number(v.timeout ?? 300);
  const maximum = Number(v['max-timeout'] ?? v.timeout ?? 900);
  const cpu = Number(v['cpu-limit'] ?? 85);
  const portWait = Number(v['port-wait'] ?? 10);
  if (!(Number.isInteger(portWait) && portWait >= 0 && portWait <= 300) || v['port-wait'] === '') {
    throw new Error('Invalid --port-wait (0-300 seconds)');
  }
  const wait = Number(v['cpu-wait'] ?? 300);
  if (!(maximum >= timeout && maximum <= 86400 && cpu >= 0 && cpu <= 100 && wait >= 3 && wait <= 86400)) {
    throw new Error('Invalid timeout or CPU limits');
  }
  if (!['http:', 'https:'].includes(url.protocol) || !/^127\.\d+\.\d+\.\d+$/.test(host) || !port ||
      url.username || url.password || !v.expect || !(timeout > 0 && Number.isFinite(timeout))) {
    throw new Error('Expected loopback URL with explicit port, --expect text and positive timeout');
  }
  if (!statSync(cwd).isDirectory()) throw new Error('Invalid service directory');
  const paths = (v.path ?? []).map(path => new URL(path, url));
  if (paths.some(p => p.origin !== url.origin || p.username || p.password)) throw new Error('Invalid check path');
  const kit = existsSync('.bdd/config.json') ? loadKitConfig() : {};
  const request = v.mode ?? kit.startupMode ?? 'auto';
  const native = v.native && JSON.parse(v.native);
  if (v.native !== undefined && (!Array.isArray(native) || !native[0] || native.some(x => typeof x !== 'string'))) {
    throw new Error('Expected --native JSON argv');
  }
  // The old explicit example is now managed here, including during engine fallback.
  const files = (v.file ?? ['docker-compose.yml']).filter(file => resolve(cwd, file) !== template);
  const prefix = ['compose', '-p', v.project, ...files.flatMap(f => ['-f', f])];
  let overlay;
  /** 依選用引擎套用本次服務專用的 Compose 覆寫檔。 */
  function compose(mode, args, options = {}, base = prefix) {
    const override = overlay ? ['--file=-'] : [];
    return run(mode, [...base, ...override, ...args], { ...options, input: overlay });
  }
  const { occupied, portWaitMs } = await checkPort(host, port, v.verified, portWait * 1000);
  /** 預檢候選模式的執行檔、必要檔案與服務設定。 */
  function available(mode) {
    if (mode === 'native') {
      if (!native || !executable(native[0], cwd)) return 'missing native command';
      if (v.requires?.some(f => !existsSync(resolve(cwd, f)))) return 'missing native dependency';
      return;
    }
    if (!v.service || !v.project || !files.length || files.some(f => !existsSync(resolve(cwd, f)))) {
      return 'missing Compose inputs';
    }
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(v.project) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v.service)) {
      throw new Error('Invalid project or service');
    }
    const info = run(mode, mode === 'docker'
      ? ['version', '--format', '{{.Server.Platform.Name}}'] : ['info', '--format', '{{.Host.Hostname}}']);
    if (info.status !== 0) return 'engine unavailable: ' + failure(info);
    if (mode === 'docker' && /podman/i.test(info.stdout)) return 'wrong engine';
    const before = compose(mode, ['ps', '-q', v.service]);
    if (before.status !== 0) return 'Compose connection unavailable: ' + failure(before);
    if (before.stdout.trim()) throw new Error('Service already running, verify its endpoint');
    /** 驗證有效設定及對外埠，要求相依服務另行準備。 */
    function validateCompose() {
      let service;
      const result = check([...prefix.slice(1), '--expect-project', v.project, '--service', v.service,
        '--publish', host + ':' + port + ':' + (v.target ?? port), '--dependencies'],
        (_, args, opts) => {
          const output = compose(mode, args.slice(-3), { ...opts, timeout: 90000 }, args.slice(0, -3));
          if (output.status === 0) {
            try { service = JSON.parse(output.stdout).services[v.service]; }
            catch { throw new Error('Invalid Compose service configuration'); }
          }
          return output;
        });
      if (result.additional.length) throw new Error('Prepare Compose dependencies separately');
      return service;
    }
    const service = validateCompose();
    overlay = angularProbe({ mode, probe: v.probe, hotReload: v['hot-reload'], cwd, name: v.service, service });
    if (overlay && !validateCompose().entrypoint?.includes('bdd-angular')) {
      throw new Error('Angular probe override was not applied');
    }
    return;
  }
  const selection = selectMode(request, occupied ? v.verified : undefined, available);
  const { mode, ownership } = selection;
  if (v.prewarm && (ownership !== 'owned' || mode !== 'native' || typeof verifyFirst !== 'function')) {
    throw Error('預熱需要本輪新啟動的原生程序');
  }
  let child, id, logs, prewarm, failed = false, healthy = false;
  const load = await waitForCpu(occupied ? 0 : cpu, wait * 1000);
  if (!occupied && await listening(host, port)) throw new Error('Endpoint became occupied before launch');
  const started = Date.now();
  const monitor = readiness(started, timeout * 1000, maximum * 1000);
  const signal = nativeWakeup();
  const failures = { refused: 0, timeout: 0, http: 0, other: 0 };
  let singleBuild = false;
  const remaining = () => monitor.remaining(Date.now());
  /** 讀取本次啟動日誌，在失敗或服務開始監聽時喚醒探測。 */
  function observe(proc) {
    for (const input of [proc.stdout, proc.stderr]) {
      if (input) createInterface({ input }).on('line', line => {
        const previous = monitor.state.serverUrlMs;
        monitor.log(line, Date.now());
        if (monitor.state.failure || previous !== monitor.state.serverUrlMs) signal.wake();
      });
    }
  }
  let interrupted = false;
  const interrupt = () => { interrupted = true; signal.wake(); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    if (ownership === 'owned') {
      if (mode === 'native') {
        const argv = nativeProbeArgs(native, v.probe, v['hot-reload']);
        singleBuild = argv !== native;
        // 授權僅傳給本輪受信任的原生預熱服務，管理及清理程序仍使用已過濾的環境。
        const nativeEnv = { ...env, ...(v.mode === 'native' && !v.probe && legacyPilotGrants(argv)) };
        if (v.prewarm) {
          prewarm = { requested: v.prewarm.length, firstRunId: v.prewarm[0].runId };
          nativeEnv.BDD_PREWARM_QUEUE = JSON.stringify(v.prewarm);
          if (policy !== undefined) {
            prewarm.policy = policy;
            nativeEnv.BDD_PREWARM_POLICY = policy;
          }
          for (const key of ['BDD_SERVICE_TOKEN', 'BDD_SERVICE_NEXT_TOKEN']) {
            if (process.env[key] !== undefined) nativeEnv[key] = process.env[key];
          }
        }
        child = spawn(argv[0], argv.slice(1), { ...childOptions, env: nativeEnv, stdio: v.probe ? ['ignore','pipe','pipe'] : 'ignore',
          detached: true });
        observe(child);
        const onExit = () => { failed = true; signal.wake(); };
        child.on('error', onExit);
        child.on('exit', onExit);
      } else {
        const up = compose(mode, ['up', '-d', '--no-deps', v.service], { timeout: remaining() });
        if (up.status !== 0) throw new Error(mode + ' compose up failed: ' + failure(up) + '. Check project logs');
        id = compose(mode, ['ps', '-q', v.service], { timeout: remaining() }).stdout?.trim();
        if (!/^[a-f0-9]{12,64}$/.test(id ?? '')) { id = null; throw new Error('Expected one running container'); }
        logs = spawn(mode, ['logs', '--follow', '--since', new Date(started).toISOString(), id],
          { ...childOptions, stdio: ['ignore', 'pipe', 'pipe'] });
        logs.on('error', () => { monitor.state.logUnavailable = true; });
        observe(logs);
      }
    }
    let nextInspect = Date.now() + 10000, firstHttpMs, checkMs, attempts = 0;
    for (;;) {
      if (failed || interrupted) throw new Error('Startup interrupted or native process exited');
      const banner = monitor.state.serverUrlMs;
      attempts++;
      const response = await probe(url, remaining(), v.expect, failures);
      if (response && !response.matches) throw new Error('Endpoint identity mismatch');
      if (response) {
        firstHttpMs ??= Date.now() - started;
        monitor.http(Date.now());
      }
      let passed = !id;
      if (id && (response || Date.now() >= nextInspect)) {
        const state = run(mode, ['inspect', '--format', '{{json .State}}', id],
          { timeout: Math.min(remaining(), 30000) });
        remaining();
        if (state.status !== 0) throw new Error('Container inspection failed: ' + failure(state));
        passed = monitor.container(JSON.parse(state.stdout));
        nextInspect = Date.now() + 15000;
      }
      if (response && passed) {
        const checkStart = Date.now();
        const checks = await Promise.all(paths.map(p => probe(p, remaining())));
        checkMs = Date.now() - checkStart;
        remaining();
        if (checks.some(x => !x)) {
          if (occupied) throw new Error('Additional endpoint failed');
          await sleep(Math.min(500, remaining()));
          continue;
        }
        if (v.prewarm) {
          await verifyFirst(remaining());
          remaining();
        }
        if (failed || interrupted) throw new Error('Service exited during checks');
        healthy = true;
        const now = Date.now();
        return { request, ...selection, portWaitMs, resource: child?.pid ?? id, ...load,
          ...(prewarm && { prewarm }),
          workspace: id ? (overlay ? 'tmpfs' : 'compose') : undefined,
          readyMs: now - started, totalMs: now - begin, buildMs: monitor.state.buildMs, firstHttpMs, checkMs,
          buildStartMs: monitor.state.buildStartMs, buildEndMs: monitor.state.buildEndMs,
          serverUrlMs: monitor.state.serverUrlMs, attempts, failures, singleBuild: child ? singleBuild : undefined,
          health: monitor.state.health, logUnavailable: monitor.state.logUnavailable,
          status: [response, ...checks].map(x => x.status) };
      }
      if (occupied) throw new Error('Existing service not ready');
      if (failed || interrupted || banner !== monitor.state.serverUrlMs) continue;
      const building = singleBuild && banner === undefined && monitor.state.phase !== 'checking';
      await signal.wait(Math.min(building ? 3000 : response ? 1000 : 400, remaining()));
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    logs?.kill();
    if (!healthy || v.probe) {
      if (id && run(mode, ['stop', id]).status !== 0) throw new Error('Stop failed for ' + id);
      if (child?.pid && !failed) {
        if (windows) {
          const stop = run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']);
          if (stop.status !== 0 && !failed && !child.kill()) {
            throw new Error('Native stop failed: ' + failure(stop));
          }
        } else process.kill(-child.pid, 'SIGTERM');
      }
    } else child?.unref();
  }
}
