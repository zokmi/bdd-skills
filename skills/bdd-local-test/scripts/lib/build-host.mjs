import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { profileWorker } from './run-profile.mjs';

/** 僅接受已存在的普通目錄，避免沿用連結指向的外部快取。 */
function directory(root) {
  if (!fs.lstatSync(root).isDirectory()) throw Error('需要普通目錄');
  return fs.realpathSync(root);
}

/** 將相對路徑、類型、內容摘要分開編碼，包含未提交與新增檔案。 */
function digest(root, inputs) {
  const hash = createHash('sha256');
  let count = 0;
  /** 逐層拒絕連結及非常規檔案。 */
  function walk(file) {
    const stat = fs.lstatSync(file);
    const name = path.relative(root, file);
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([name, 'dir']));
      for (const child of fs.readdirSync(file).sort()) walk(path.join(file, child));
    } else if (stat.isFile()) {
      const content = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      hash.update(JSON.stringify([name, content]));
      count++;
    } else throw Error('不支援連結或特殊檔案');
  }
  for (const input of inputs) {
    if (input === '.') { walk(root); continue; }
    const parts = input.split(/[\\/]/);
    if (parts.some(p => !p || p === '.' || p === '..' || p.includes(':'))) throw Error('建置輸入路徑不符');
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) throw Error('輸入路徑含連結');
    }
    walk(path.join(dir, parts.at(-1)));
  }
  if (!count) throw Error('建置輸入或產物為空');
  return hash.digest('hex');
}

/** 使用同一安裝期間的唯一識別碼。異動或監看失敗時停用，重新核准安裝後另建監看。 */
export function watchInstallation(root) {
  const dir = directory(root);
  const token = randomUUID();
  let valid = true;
  const watcher = fs.watch(dir, { recursive: true }, () => { valid = false; });
  watcher.on('error', () => { valid = false; });
  watcher.on('close', () => { valid = false; });
  return {
    /** 等候本輪檔案事件送達後才提供安裝識別碼。 */
    async dependencies() {
      await setImmediate();
      if (!valid || directory(dir) !== dir) throw Error('相依安裝有異動或監看失效');
      return token;
    },
    /** 停止監看並拒絕再次借用。 */
    close() { valid = false; watcher.close(); },
  };
}

/** 快取索引只接受本機自建的單層目錄及完整產物指紋。 */
function lookup(cache, index, key) {
  const stat = fs.lstatSync(index, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 4096) throw Error('快取索引不符');
  try {
    const row = JSON.parse(fs.readFileSync(index, 'utf8'));
    if (row.key !== key || typeof row.name !== 'string' || !/^build-[a-zA-Z0-9]{6}$/.test(row.name)) return;
    const dir = path.join(cache, row.name);
    if (fs.lstatSync(dir).isDirectory() && digest(dir, ['.']) === row.version) return { dir, version: row.version };
  } catch {
    // 舊產物缺失或破損時另建新目錄，不覆寫原件。
  }
}

/** 限定同一可信宿主循序借用匿名唯讀前台。每次都重新核對輸入、產物與實際服務。 */
export function createBuildHost({ source, cache, inputs, dependencies, build, start, probe }) {
  source = directory(source);
  cache = directory(cache);
  if (source === cache || cache.startsWith(source + path.sep) || source.startsWith(cache + path.sep) ||
      !Array.isArray(inputs) || !inputs.length || ![dependencies, build, start, probe].every(fn => typeof fn === 'function')) {
    throw Error('需要獨立快取目錄、建置輸入及完整回呼');
  }
  const files = [...inputs].sort();
  let active;
  let busy = false;

  /** 僅關閉此宿主自行開啟的端點。 */
  async function release() {
    if (!active) return;
    active.retired = true;
    await active.service.close();
    active = undefined;
  }

  /** 每次探測使用新挑戰值，禁止以歷史回執或單純存活取代版本核對。 */
  async function healthy() {
    const challenge = randomUUID();
    try {
      if (active.retired || active.service.url !== active.url) return false;
      const reply = await probe(active.service, challenge);
      return active.service.url === active.url && reply?.challenge === challenge && reply.version === active.version;
    } catch { return false; }
  }

  /** 在建置前後及借用前核實來源，使用獨立目錄原子發布成功結果。 */
  async function prepare({ revision, recipe, isolationId }) {
    if (active?.retired) await release();
    /** 版本、建置參數及安裝識別由可信環境負責者提供。 */
    async function fingerprint() {
      const installation = await dependencies();
      if (![revision, recipe, isolationId, installation].every(v => typeof v === 'string' && v.trim())) throw Error('缺少建置身分');
      const data = [1, source, revision, recipe, installation, process.version, process.platform, process.arch, digest(source, files)];
      return createHash('sha256').update(JSON.stringify(data)).digest('hex');
    }
    const key = await fingerprint();
    const index = path.join(cache, key + '.json');
    let artifact = lookup(cache, index, key);
    const buildHit = Boolean(artifact);
    if (!artifact) {
      const dir = fs.mkdtempSync(path.join(cache, 'build-'));
      await profileWorker('build', () => build(dir));
      const version = digest(dir, ['.']);
      if (await fingerprint() !== key) throw Error('建置期間來源變動');
      const temp = path.join(cache, randomUUID() + '.tmp');
      fs.writeFileSync(temp, JSON.stringify({ key, name: path.basename(dir), version }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, index);
      artifact = { dir, version };
    }
    const { dir, version } = artifact;
    const serviceHit = Boolean(active && active.dir === dir && active.version === version &&
      active.isolationId === isolationId && await healthy());
    if (!serviceHit) {
      await release();
      const service = await start(Object.freeze({ dir, version, isolationId }));
      active = { service, dir, version, isolationId };
      active.url = service.url;
      if (typeof active.url !== 'string') throw Error('本機服務網址不符');
      const url = new URL(active.url);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password ||
          url.search || url.hash) throw Error('只接受本機隔離服務');
      if (!await healthy()) throw Error('受測服務版本探測失敗');
    }
    if (await fingerprint() !== key) throw Error('服務準備期間來源變動');
    if (active.service.url !== active.url) throw Error('本機服務網址已改變');
    const receipt = Object.freeze({ key, dir, version, url: active.url, buildHit, serviceHit });
    /** 批次結束不能靜默改用新服務，核實仍是原本的來源、端點及產物。 */
    async function recheck() {
      if (!await healthy() || await fingerprint() !== key || digest(dir, ['.']) !== version ||
          active.service.url !== receipt.url) throw Error('批次期間建置或服務漂移');
    }
    return { receipt, recheck };
  }

  /** 同一批借用完成前持有宿主，異常時等候清理並保留兩側錯誤。 */
  async function borrow(request, use) {
    if (busy) throw Error('建置宿主使用中');
    busy = true;
    try { return await use(await profileWorker('serviceReady', () => prepare(request))); }
    catch (error) {
      try { await release(); }
      catch (cleanup) { throw new AggregateError([error, cleanup], '執行與清理均失敗'); }
      throw error;
    } finally { busy = false; }
  }

  return {
    /** 借用期間不可切換版本或關閉。失敗後不留用該服務。 */
    run(request, use) {
      return borrow(request, ({receipt}) => use(receipt));
    },
    /** 同版本同隔離槽、全部已就緒的獨立匿名唯讀檢查才可一起借用。 */
    async runReady(request, checks) {
      if (!Array.isArray(checks) || !checks.length || checks.length > 16 ||
          [...checks].some(fn => typeof fn !== 'function')) throw Error('需要 1 至 16 項已就緒檢查');
      const tasks = [...checks];
      return borrow(request, async ({receipt,recheck}) => {
        const rows = await Promise.allSettled(tasks.map(async task => task(receipt)));
        const errors = rows.filter(row => row.status === 'rejected').map(row => row.reason);
        if (errors.length > 1) throw new AggregateError(errors, '多項唯讀檢查失敗');
        if (errors.length) throw errors[0];
        await recheck();
        return rows.map(row => row.value);
      });
    },
    /** 釋放本次擁有的服務，保留私有建置快取。 */
    async close() {
      if (busy) throw Error('建置宿主使用中');
      busy = true;
      try { await release(); } finally { busy = false; }
    },
  };
}
