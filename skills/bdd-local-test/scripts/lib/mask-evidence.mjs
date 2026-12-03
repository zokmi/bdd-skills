import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { readBddOutputConfig } from './bdd-output-config.mjs';
import { evidenceFolder, isEvidenceImage, maskRecord, readMaskLedger, setMaskRecord, sha256File, updateMaskLedger } from './mask-ledger.mjs';
import { artifact, wildcard } from './summary-evidence.mjs';
import { compileWindowsTool } from './windows-compiler.mjs';

const run = promisify(execFile);
let renderer;

const evidenceFile = (dir, relative) => artifact(dir, relative, true);

function listImages(dir, pattern) {
  const files = [];
  function visit(relative) {
    const entry = path.join(dir, relative);
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error('Linked evidence not accepted: ' + relative);
    if (!stat.isDirectory()) return;
    const children = fs.readdirSync(entry, { withFileTypes: true }).filter(child =>
      child.isDirectory() || child.isSymbolicLink() || (child.isFile() && isEvidenceImage(child.name)));
    children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const child of children) {
      const name = relative + '/' + child.name;
      if (child.isDirectory() || child.isSymbolicLink()) visit(name);
      else if (!pattern || matches(pattern, name)) files.push(name);
    }
  }
  const folder = evidenceFolder(dir);
  if (folder) visit(folder);
  return files;
}

function state(dir, relative, record) {
  if (!record) return 'unmasked';
  return typeof record.sha256 === 'string' && record.sha256.toUpperCase() === sha256File(evidenceFile(dir, relative)) ? 'masked' : 'stale';
}

function maskStatus(dir, brief, pattern) {
  const ledger = readMaskLedger(dir);
  const images = listImages(dir, pattern);
  const files = [];
  const problems = [];
  for (const file of images) {
    const record = maskRecord(ledger, file);
    const status = state(dir, file, record);
    if (!brief) files.push({ file, state: status, method: record?.method ?? null });
    if (status !== 'masked') problems.push(brief ? { file, state: status } : file);
  }
  const counts = { dir, total: images.length, masked: images.length - problems.length };
  return brief ? { ...counts, problems } : { ...counts, unmasked: problems, files };
}

function matches(pattern, relative) {
  return pattern.test(path.posix.basename(relative)) || pattern.test(relative);
}

function recordedAt(now) {
  const offset = -now.getTimezoneOffset();
  const local = new Date(now.getTime() + offset * 60000).toISOString().slice(0, 19);
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
  return local + (offset < 0 ? '-' : '+') + hours + ':' + minutes;
}

function rulesFor(dir) {
  const rects = readBddOutputConfig(dir)?.mask?.rects;
  if (!rects || (Array.isArray(rects) && !rects.length)) throw new Error('.bdd/config.json 沒有 mask.rects 規則可套用');
  const patterns = new Map();
  return [rects].flat().map(rule => {
    if (typeof rule?.glob !== 'string' || !rule.glob || !Array.isArray(rule.rect) || rule.rect.length !== 4 ||
        !rule.rect.every(n => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647)) {
      throw new Error('mask.rects 規則需要 glob 與四個整數座標');
    }
    let pattern = patterns.get(rule.glob);
    if (!pattern) {
      pattern = { glob: wildcard(rule.glob, true) };
      patterns.set(rule.glob, pattern);
    }
    return { name: rule.name ?? rule.glob, pattern, rect: rule.rect, color: rule.color || '#FFFFFF' };
  });
}

async function apply(dir, images, ledger, opts, at) {
  const rules = rulesFor(dir);
  const jobs = [];
  const skippedAlreadyMasked = opts.brief ? undefined : [];
  let skippedAlreadyMaskedCount = 0;
  for (const relative of images) {
    const basename = path.posix.basename(relative);
    const matched = rules.filter(({ pattern }) => {
      if (pattern.file !== relative) {
        pattern.file = relative;
        pattern.matched = pattern.glob.test(basename) || pattern.glob.test(relative);
      }
      return pattern.matched;
    });
    if (!matched.length) continue;
    const input = evidenceFile(dir, relative);
    const original = sha256File(input);
    const recorded = maskRecord(ledger, relative)?.sha256;
    if (!opts.force && typeof recorded === 'string' && recorded.toUpperCase() === original) {
      if (skippedAlreadyMasked) skippedAlreadyMasked.push(relative);
      else skippedAlreadyMaskedCount++;
      continue;
    }
    jobs.push({ relative, input, matched, original });
  }
  if (jobs.length) {
    renderer ??= compileWindowsTool('mask-rectangles', fileURLToPath(new URL('./mask-rectangles.cs', import.meta.url)),
      ['System.dll', 'System.Drawing.dll', 'System.Web.Extensions.dll']);
    const exe = await renderer;
    const stage = fs.mkdtempSync(path.join(dir, '.bdd-mask-stage-'));
    try {
      const usedRules = [];
      function ruleIndex(rule) {
        if (rule.index === undefined) {
          rule.index = usedRules.length;
          usedRules.push({ rect: rule.rect, color: rule.color });
        }
        return rule.index;
      }
      const requests = jobs.map((job, i) => ({
        input: job.input, output: path.join(stage, String(i)),
        rules: job.matched.map(ruleIndex),
      }));
      const requestFile = path.join(stage, 'jobs.json');
      const batch = { rules: usedRules, jobs: requests };
      fs.writeFileSync(requestFile, JSON.stringify(batch), { flag: 'wx', mode: 0o600 });
      await run(exe, [requestFile], { cwd: path.dirname(exe), windowsHide: true });
      // Validate the entire batch before replacing any evidence. Hash the staged
      // output, so a later edit of the published image always invalidates its record.
      for (const job of jobs) {
        if (sha256File(evidenceFile(dir, job.relative)) !== job.original) throw new Error('Evidence changed during masking: ' + job.relative);
      }
      for (const [i, job] of jobs.entries()) {
        const sha256 = sha256File(requests[i].output);
        fs.renameSync(requests[i].output, evidenceFile(dir, job.relative));
        setMaskRecord(ledger, job.relative, {
          method: 'rect', rules: job.matched.map(rule => rule.name), sha256, note: opts.note, at,
        });
      }
    } finally {
      fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return { dir, applied: jobs.map(j => j.relative),
    ...(opts.brief ? { skippedAlreadyMaskedCount } : { skippedAlreadyMasked }) };
}

export async function maskCommand(args) {
  const str = { type: 'string' }, flag = { type: 'boolean' };
  const { values: opts } = parseArgs({ args, options: {
    dir: str, status: flag, brief: flag, mark: flag, apply: flag, force: flag,
    pattern: str, method: str, note: str,
  } });
  if (!opts.dir || [opts.mark, opts.apply, opts.status].filter(Boolean).length !== 1) {
    throw new Error('請指定 --dir，並擇一指定 --status、--apply 或 --mark');
  }
  if (opts.brief && opts.mark) throw new Error('--brief 須搭配 --status 或 --apply');
  if (opts.force && !opts.apply) throw new Error('--force 須搭配 --apply');
  if (opts.method !== undefined && !opts.mark) throw new Error('--method 須搭配 --mark');
  if (opts.note !== undefined && opts.status) throw new Error('--note 須搭配 --mark 或 --apply');
  if (opts.pattern === '') throw new Error('--pattern 需要檔名或相對路徑樣式');
  opts.note ??= '';
  const pattern = opts.pattern && opts.pattern !== '*' ? wildcard(opts.pattern, true) : null;
  const dir = path.resolve(opts.dir);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error('BDD 輸出目錄不存在或是連結：' + dir);
  const method = opts.method?.toLowerCase();
  if (opts.method !== undefined && !['css', 'exempt'].includes(method)) throw new Error('--method 僅接受 css 或 exempt');
  let result;
  if (opts.status) {
    result = maskStatus(dir, opts.brief, pattern);
  } else {
    if (opts.mark && !method) throw new Error('--mark 需要 --method css 或 exempt');
    if (opts.mark && method === 'exempt' && !opts.note.trim()) throw new Error('exempt 必須以 --note 寫明為何不需遮罩');
    result = await updateMaskLedger(dir, ledger => {
      const images = listImages(dir, pattern);
      const at = recordedAt(new Date());
      if (opts.apply) return apply(dir, images, ledger, opts, at);
      if (!images.length) throw new Error('沒有圖片符合 ' + (opts.pattern ?? '*'));
      for (const file of images) {
        setMaskRecord(ledger, file, { method, sha256: sha256File(evidenceFile(dir, file)), note: opts.note, at });
      }
      return { dir, method, marked: images };
    }, result => !opts.apply || result.applied.length > 0);
  }
  if (pattern && !opts.mark) result.pattern = opts.pattern;
  console.log(JSON.stringify(result));
  return 0;
}
