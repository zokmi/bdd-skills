import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadBddOutputConfig } from './bdd-output-config.mjs';
import { parseMaskLedger, isEvidenceImage, maskRecord } from './mask-ledger.mjs';
import { addSnapshots, archiveSourceStat, deduplicate, fileEntry, hashBytes, readArchiveEntries, sourceFiles } from './archive-pack.mjs';
import { safePathComponent } from './archive-limits.mjs';
import { archiveLocation, repository, storeArchive } from './archive-store.mjs';
import { archiveIssue } from './archive-index.mjs';
import { optimizeImages } from './archive-images.mjs';
import { decodeArchiveText } from './archive-text.mjs';

/** 盤點輸出後，逐一核對並讀取封存來源。 */
async function readSource(source) {
  let files = await sourceFiles(source, ['REPORT.md', 'verification.json']);
  const flattened = [];
  const legacy = files.find(file => file.name.toLowerCase() === 'evidence.zip');
  if (legacy) {
    await archiveSourceStat(legacy.path);
    const { expandArchive } = await import('./extract.mjs');
    const result = await expandArchive({ archive: legacy.path, to: source, evidenceZip: true, includeHashes: false });
    flattened.push(...result.writtenPaths.map(file => path.relative(source, file).split(path.sep).join('/')));
    files = (await sourceFiles(source)).filter(file => file.path !== legacy.path);
  }
  const json = new Map();
  const reportValidation = files.some(file => /^evidence\//i.test(file.name)) ? null : await import('./archive-report.mjs');
  let smallReport;
  /** JSON 與小型報告也必須在讀取前核對，避免略過串流路徑的防護。 */
  async function readEntry(file) {
    const key = process.platform === 'win32' ? file.name.toLowerCase() : file.name;
    if (key === 'verification.json' || key === 'masking.json') {
      const { mtime } = await archiveSourceStat(file.path);
      const data = await readFile(file.path);
      json.set(key, decodeArchiveText(data));
      return { name: file.name, data, sha256: hashBytes(data), size: data.length, mtime, extra: {} };
    } else if (reportValidation && /^report\.md$/i.test(file.name)) {
      smallReport = await reportValidation.readSmallReport(file);
      if (smallReport) return smallReport.entry;
    }
    return fileEntry(file.name, file.path);
  }
  files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const entries = await readArchiveEntries(files, readEntry);
  const verification = JSON.parse(json.get('verification.json'));
  const last = verification.rounds?.at(-1);
  const scenarios = last?.scenarios ?? [];
  if (!Array.isArray(scenarios)) throw new Error('verification.json 的 scenarios 必須為陣列');
  const ledger = parseMaskLedger(json.get('masking.json') ?? '{}');
  const unmasked = [];
  if (reportValidation) {
    await reportValidation.verifyReportEvidence(entries, ledger, verification.rounds, smallReport);
  } else if (!scenarios.length && !entries.some(e => /\.feature$/i.test(e.name))) {
    const checks = last?.engineeringChecks;
    if (!Array.isArray(checks) || !checks.length || checks.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('缺少情境或工程檢查：沒有 .feature、受測 scenarios 或工程檢查編號');
    }
  }
  if (!reportValidation) for (const entry of entries) {
    if (/^evidence\//i.test(entry.name) && isEvidenceImage(entry.name) &&
        String(maskRecord(ledger, entry.name)?.sha256).toUpperCase() !== entry.sha256) unmasked.push(entry.name);
  }
  return { entries, ledger, last, scenarios, flattened, legacy, unmasked, hasEvidence: !reportValidation };
}

export async function archiveCommand(args) {
  const names = ['dir', 'archive-root', 'destination', 'commit', 'issue', 'allow-unmasked-reason'];
  const { values: options } = parseArgs({ args, options: Object.fromEntries(names.map(k => [k, { type: 'string' }])) });
  if (!options.dir) throw new Error('請以 --dir 指定 BDD 輸出目錄');
  const source = path.resolve(options.dir);
  if (!(await lstat(source)).isDirectory()) throw new Error(`BDD 輸出不是一般目錄：${source}`);
  const topic = safePathComponent(path.basename(source));
  const { repo, worktrees } = repository(source);
  const warnings = [];
  const settings = loadBddOutputConfig(source, worktrees[0]);
  const { config } = settings;
  const setting = String(config.webp ?? 'auto').toLowerCase();
  if (!['auto', 'off'].includes(setting)) throw new Error(`.bdd/config.json 的 webp 只能是 auto 或 off：${setting}`);
  const { webpWorkers, webpCache = true } = config;
  if (webpWorkers !== undefined && (!Number.isInteger(webpWorkers) || webpWorkers < 1 || webpWorkers > 4)) {
    throw new Error('webpWorkers 必須是 1 到 4 的整數');
  }
  if (typeof webpCache !== 'boolean') throw new Error('webpCache 必須是布林值');
  const reason = options['allow-unmasked-reason'];
  if (reason !== undefined && !reason.trim()) throw new Error('--allow-unmasked-reason 必須寫明理由');
  const { entries, ledger, last, scenarios, flattened, legacy, unmasked, hasEvidence } = await readSource(source);
  const fileCount = entries.length;
  const maskRequired = Boolean(config.mask?.required ?? true);
  if (unmasked.length && maskRequired && !reason) {
    throw new Error(`有 ${unmasked.length} 張圖片沒有有效的遮罩紀錄，不能封存：\n  ${unmasked.slice(0, 20).join('\n  ')}\n請以 node bdd.mjs mask-evidence 套用或登記遮罩`);
  }
  const commit = options.commit || last?.head;
  if (typeof commit !== 'string' || !commit) throw new Error('verification.json 沒有任何輪次的 head，請以 --commit 指定受測 SHA');
  const issue = archiveIssue({ issue: options.issue, sourceDir: source, topic }, { includeBatchDirectory: true });
  const location = await archiveLocation({ options, settings, worktrees, topic, commit, issue, warnings });
  let staging;
  const stagingDir = () => staging ??= mkdtemp(path.join(os.tmpdir(), 'bdd-archive-'));
  try {
    await addSnapshots(entries, repo, commit, scenarios, stagingDir, { privateStaging: true });
    const stats = {};
    const cacheDir = webpCache && !unmasked.length ? path.join(location.root, '.bdd-webp-cache') : undefined;
    const { webp, rewrittenLinks } = await optimizeImages(entries, ledger, hasEvidence ? setting : 'off', stagingDir, warnings,
      { workers: webpWorkers, cacheDir, stats });
    const plan = deduplicate(entries);
    const masked = unmasked.length === 0;
    const createdAt = new Date().toISOString();
    const manifest = {
      schema: 2, tool: 'bdd-local-test/bdd.mjs archive', issue, topic, commit,
      features: scenarios.map(s => s.path), createdAt, masked, maskRequired, unmasked,
      unmaskedReason: masked ? null : reason ?? null, flattenedFrom: legacy ? ['evidence.zip'] : [],
      sourceFileCount: fileCount, storedFileCount: plan.stored.length, files: plan.files, webp, rewrittenLinks, aliases: plan.aliases,
    };
    const event = { event: 'created', archive: location.target, name: path.basename(location.target), issue, topic, commit,
      repo: worktrees[0], sourceDir: source, webp: webp.converted > 0, at: createdAt };
    const { sourceBytes, ...stored } = await storeArchive(location, plan, manifest, event);
    const maxAttachmentBytes = config.maxAttachmentBytes ?? null;
    const exceedsAttachmentLimit = Boolean(maxAttachmentBytes && stored.sizeBytes > maxAttachmentBytes);
    if (!masked) warnings.push(`有 ${unmasked.length} 張圖片未登記遮罩，此封存不可上傳 issue；需要上傳時先遮罩再重新封存`);
    if (exceedsAttachmentLimit) warnings.push(`封存檔 ${stored.sizeBytes} 位元組超過附件上限 ${maxAttachmentBytes}`);
    console.log(JSON.stringify({ source, archive: location.target, archiveRoot: location.root, archiveRootSource: location.rootSource,
      index: location.index, commit, fileCount, storedFileCount: plan.stored.length, aliasCount: entries.length - plan.stored.length,
      sourceBytes, ...stored, masked, flattened, maxAttachmentBytes, exceedsAttachmentLimit,
      webpWorkers: stats.workers ?? 0, webpCacheHits: stats.hits ?? 0,
      webpEncoder: webp.encoder, webpConverted: webp.converted, webpSavedBytes: webp.savedBytes, warnings }));
    return 0;
  } finally {
    if (staging) await rm(await staging, { recursive: true, force: true });
  }
}
