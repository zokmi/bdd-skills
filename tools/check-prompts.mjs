import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';

const root = fileURLToPath(new URL('../', import.meta.url));
const isPrompt = file => /^skills\/[^/]+\/(?:SKILL|references\/.+)\.md$/.test(file);
const normalize = text => text.replace(/\r\n/g, '\n');
const local = 'skills/bdd-local-test/';
const pathOf = name => name.startsWith('bdd-') ? 'skills/' + name + '/SKILL.md' : local + 'references/' + name + '.md';

export function workspace() {
  const files = new Map();
  for (const dir of readdirSync(root + 'skills', { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    const prefix = 'skills/' + dir.name + '/';
    const names = readdirSync(root + prefix);
    const paths = ['SKILL.md'];
    if (names.includes('references')) {
      for (const name of readdirSync(root + prefix + 'references', { recursive: true })) {
        paths.push('references/' + name.replaceAll('\\', '/'));
      }
    }
    for (const name of paths) {
      const file = prefix + name;
      if (isPrompt(file)) files.set(file, normalize(readFileSync(root + file, 'utf8')));
    }
  }
  return files;
}

// Compare to a local Git tree without checking it out or writing temporary files.
function revision(ref) {
  const git = (args, input) => execFileSync('git', args, { cwd: root, input, maxBuffer: 16 * 1024 * 1024 });
  const tree = git(['rev-parse', '--verify', '--end-of-options', ref + '^{tree}']).toString().trim();
  const entries = promptEntries(git(['ls-tree', '-rz', tree, '--', 'skills']).toString());
  if (!entries.size) throw Error('No prompts in ' + ref);
  const bytes = git(['cat-file', '--batch'], [...entries.keys()].join('\n') + '\n');
  return decodePrompts(entries, bytes);
}

// Group identical blobs before sending the request to Git. Paths may contain tabs.
export function promptEntries(tree) {
  const entries = new Map();
  for (const row of tree.split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    if (tab < 0) throw Error('Invalid Git tree entry');
    const file = row.slice(tab + 1);
    if (!isPrompt(file)) continue;
    const [mode, type, oid] = row.slice(0, tab).split(' ');
    if (!/^100(?:644|755)$/.test(mode) || type !== 'blob' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) {
      throw Error('Invalid Git prompt entry: ' + file);
    }
    if (!entries.has(oid)) entries.set(oid, []);
    entries.get(oid).push(file);
  }
  return entries;
}

export function decodePrompts(entries, bytes) {
  const docs = new Map();
  let offset = 0;
  for (const [oid, files] of entries) {
    const end = bytes.indexOf(10, offset);
    const header = end < 0 ? '' : bytes.toString('utf8', offset, end);
    const length = Number(header.split(' ')[2]);
    if (!Number.isSafeInteger(length) || length < 0 || header !== oid + ' blob ' + length) {
      throw Error('Invalid Git blob header for ' + files[0]);
    }
    const start = end + 1;
    offset = start + length;
    if (bytes[offset] !== 10) throw Error('Invalid Git blob boundary for ' + files[0]);
    const text = normalize(bytes.toString('utf8', start, offset));
    for (const file of files) docs.set(file, text);
    offset++;
  }
  if (offset !== bytes.length) throw Error('Unexpected trailing Git data');
  return docs;
}

// Fixed reading lists for specific steps, not entire acceptance runs.
// A file is counted once within one role, again for each additional worker.
const cases = {
  planning: ['execution-workflow', 'execution-mode', 'execution-order'],
  sharedFix: ['fix-and-retest', 'parallel-rerun'],
  continueDispatch: ['resume-run', 'parallel-scheduling'],
  issueStage: ['execution-order', 'stage-writeback'],
  entry: ['bdd-local-test'],
  dispatchCheck: ['parallel-bdd-contract'],
  service: ['service-startup'],
  commonExecution: ['local-execution'],
  round: ['verification-round'],
  reportFields: ['reporting'],
  data: ['service-data-preparation'],
  selection: ['bdd-test-plan'],
  summaryCheck: ['parallel-summary'],
  plan: ['bdd-test-plan', 'quality-gate', 'scenario-planning'],
  dispatch: ['parallel-bdd', 'parallel-bdd-contract', 'parallel-assignment'],
  summary: ['parallel-followup', 'parallel-summary'],
  paging: ['summary-pages'],
  launch: ['bdd-environment-prepare', 'environment-confirmation', 'service-startup', 'service-launch'],
  reuse: ['bdd-environment-prepare', 'environment-confirmation', 'service-startup'],
  fixtures: ['bdd-fixture-prepare', 'environment-confirmation', 'service-data-preparation'],
  api: ['parallel-worker', 'test-kit-api', 'parallel-worker-result'],
  browser: ['worktree-playwright'],
  ui: ['parallel-worker', 'local-execution', 'execution-ui', 'worktree-playwright', 'parallel-worker-result'],
  check: ['bdd-verification-check', 'verification-round'],
  retention: ['fixture-retention'],
  report: ['reporting', 'preparation-timing', 'report-closeout'],
};
const previous = {
  continueDispatch: ['parallel-bdd', 'parallel-followup', 'parallel-bdd-contract'],
  dispatch: ['parallel-bdd', 'parallel-bdd-contract'],
  paging: ['parallel-summary'],
  launch: ['bdd-local-test', 'environment-confirmation', 'service-startup'],
  reuse: ['bdd-local-test', 'environment-confirmation', 'service-startup'],
  fixtures: ['bdd-local-test', 'environment-confirmation', 'service-data-preparation'],
  ui: ['parallel-worker', 'local-execution', 'worktree-playwright', 'parallel-worker-result'],
  retention: ['service-data-preparation'],
  report: ['reporting'],
};

// Keep one measurement per path within a comparison. No cross-run content cache.
export function createMeter(tokenize = encode) {
  const cache = new Map();
  return (file, text) => {
    const previous = cache.get(file);
    if (previous?.text === text) return previous;
    let chars = 0;
    for (const _ of text) chars++;
    let discovery = 0;
    if (file.endsWith('/SKILL.md')) {
      const end = text.indexOf('\n---\n');
      const header = (end < 0 ? text : text.slice(0, end)).replace(/^\uFEFF/, '');
      discovery = tokenize(header.split('\n').filter(row => /^(name|description):/.test(row)).join('\n')).length;
    }
    const entry = Object.freeze({ text, chars, tokens: tokenize(text).length, discovery });
    cache.set(file, entry);
    return entry;
  };
}

export function measure(files, legacy = false, baseline = false, meter = createMeter()) {
  const sizes = new Map();
  let discovery = 0;
  for (const [file, text] of files) {
    const value = meter(file, text);
    sizes.set(file, { chars: value.chars, tokens: value.tokens });
    discovery += value.discovery;
  }
  // Before the routing split, recovery guidance lived in the coordinator documents.
  const routes = { ...cases };
  if (baseline && !files.has(pathOf('resume-run')) && !files.has(pathOf('stage-writeback'))) {
    routes.continueDispatch = ['parallel-bdd', 'parallel-followup', 'parallel-scheduling'];
    routes.issueStage = ['execution-order'];
  }
  const bundled = baseline && !files.has(pathOf('worker-evidence'));
  const detail = name => bundled ? [] : [name];
  const worker = ['parallel-worker', 'parallel-worker-result'];
  routes.engineering = [...worker, ...detail('worker-evidence')];
  routes.apiSetup = [...routes.api, ...detail('api-example')];
  routes.database = [...worker, 'test-kit-sql'];
  routes.databaseSetup = [...routes.database, ...detail('sql-examples')];
  routes.isolatedBrowser = [...routes.browser, ...detail('playwright-isolated')];
  routes.uiEvidence = [...(legacy ? previous.ui : routes.ui), ...detail('worker-evidence'), ...detail('playwright-isolated')];
  // Old guides embedded fixture lookup, sequential access and endpoint verification.
  const optional = name => baseline && !files.has(pathOf(name)) ? [] : [name];
  // Keep batch creation in dispatch and in the three-worker estimate.
  const dispatchBase = legacy ? previous.dispatch : routes.dispatch;
  routes.singleDispatch = [...dispatchBase, ...optional('dispatch-single')];
  routes.dispatch = [...dispatchBase, ...optional('dispatch-batch')];
  routes.allDispatch = [...routes.dispatch, ...optional('dispatch-single')];
  const ui = legacy ? previous.ui : routes.ui;
  routes.uiScreenshots = [...ui, ...optional('execution-screenshots')];
  routes.uiEvidence.push(...optional('execution-screenshots'));
  routes.uiExceptions = [...routes.uiEvidence, ...optional('execution-exceptions')];
  routes.executionAll = [...routes.commonExecution, ...optional('execution-exceptions')];
  const fixtureKit = baseline && !files.has(pathOf('bdd-fixture-prepare')) ? 'bdd-local-test' : 'bdd-fixture-prepare';
  const lookup = baseline && !files.has(pathOf('fixture-lookup')) ? 'service-data-preparation' : 'fixture-lookup';
  routes.fixtures = [fixtureKit, 'environment-confirmation', lookup];
  routes.fixtureSequence = [...routes.fixtures, ...optional('fixture-sequence')];
  routes.launch = [...routes.launch, ...optional('service-readiness')];
  routes.recheckService = [...(legacy ? previous.reuse : routes.reuse), ...optional('service-readiness')];
  routes.prepareAll = ['service-data-preparation', 'service-startup', lookup,
    ...optional('fixture-sequence'), ...optional('service-readiness')];
  // Keep growth in a frequently repeated handoff visible even if another step shrinks.
  for (const [key, name] of Object.entries({
    readiness: 'run-query', coordination: 'run-coordination', insights: 'run-insights',
    workerIntake: 'parallel-worker', workerResult: 'parallel-worker-result',
    dispatchEntry: 'parallel-bdd', adoption: 'parallel-followup', handoff: 'parallel-assignment',
    targetCheck: 'environment-confirmation', serviceLaunch: 'service-launch',
  })) {
    if (!baseline || files.has(pathOf(name))) routes[key] = [name];
  }
  // Historical guides bundled setup, writes and recovery into their parent pages.
  const runRoutes = {
    resourceHandoff: ['run-query', 'run-needs'],
    observeRun: ['run-query', 'run-observation'],
    claimRun: ['run-query', 'run-coordination'],
    setupRun: ['run-query', 'run-observation', 'run-coordination', 'run-registry'],
    writeRun: ['run-query', 'run-coordination', 'run-write'],
    recoverRun: ['run-query', 'run-coordination', 'run-recovery'],
    timedRun: ['run-query', 'run-coordination', 'run-clock', 'run-insights'],
    allRunGuides: ['run-query', 'run-needs', 'run-observation', 'run-coordination', 'run-registry',
      'run-write', 'run-recovery', 'run-clock', 'run-insights'],
  };
  const parents = ['run-query', 'run-coordination', 'run-insights'];
  for (const [key, names] of Object.entries(runRoutes)) {
    if (baseline && names.some(name => parents.includes(name) && !files.has(pathOf(name)))) continue;
    routes[key] = baseline ? names.filter(name => files.has(pathOf(name))) : names;
  }
  const totals = { discovery };
  for (const [key, names] of Object.entries(routes)) {
    totals[key] = 0;
    for (const name of new Set((legacy && previous[key]) || names)) {
      const size = sizes.get(pathOf(name));
      if (!size) throw Error('Missing prompt for ' + key + ': ' + name);
      totals[key] += size.tokens;
    }
  }
  totals.threeApiGroups = totals.dispatch + 3 * totals.api + totals.summary;
  return { totals, sizes };
}

export function checkPrompts(files, totals, limits) {
  const errors = [];
  const paragraphs = new Map();
  const anchors = new Map();
  function headings(name, doc) {
    if (anchors.has(name)) return anchors.get(name);
    const ids = new Set();
    let fence;
    for (const line of doc.split('\n')) {
      const marker = /^ {0,3}(\u0060{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
        continue;
      }
      if (marker) { fence = marker[1]; continue; }
      const heading = /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(line);
      if (!heading) continue;
      const base = heading[1].replace(/\s+#+\s*$/, '').trim().toLowerCase()
        .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replaceAll(' ', '-');
      let id = base, suffix = 0;
      while (ids.has(id)) id = base + '-' + ++suffix;
      ids.add(id);
    }
    anchors.set(name, ids);
    return ids;
  }
  const workers = new Set(['parallel-worker', 'parallel-worker-result', 'local-execution', 'worker-evidence',
    'execution-ui', 'execution-screenshots', 'execution-exceptions', 'test-kit-api'].map(pathOf));
  const coordinator = new Set([
    'execution-mode', 'execution-workflow', 'parallel-followup', 'resume-run', 'bdd-local-test',
    'parallel-bdd-contract', 'parallel-assignment', 'dispatch-single', 'dispatch-batch', 'parallel-summary', 'parallel-bdd', 'run-query', 'run-coordination', 'run-insights',
    'run-clock', 'run-observation', 'run-registry', 'run-recovery', 'run-write', 'run-needs',
  ].map(pathOf));
  for (const [file, text] of files) {
    for (const [, href] of text.matchAll(/\]\(([^\s)]+)\)/g)) {
      const [rawTarget, rawAnchor] = href.split(/#(.*)/s);
      if (/^[a-z][\w+.-]*:/i.test(rawTarget) || rawTarget.startsWith('//')) continue;
      let target, anchor;
      try {
        target = decodeURIComponent(rawTarget);
        anchor = rawAnchor && decodeURIComponent(rawAnchor);
      } catch {
        errors.push(file + ' invalid link encoding ' + href);
        continue;
      }
      if (target && !target.endsWith('.md')) continue;
      const name = target ? posix.join(posix.dirname(file), target) : file;
      if (!isPrompt(name) && name.includes('/assets/')) continue;
      if (workers.has(file) && coordinator.has(name)) {
        errors.push('Worker should not load coordinator instructions: ' + name);
      }
      const doc = files.get(name);
      if (doc === undefined) errors.push(file + ' missing ' + name);
      else if (anchor && !headings(name, doc).has(anchor)) errors.push(file + ' unknown anchor ' + href);
    }
    for (const raw of text.split(/\n\s*\n/)) {
      const block = raw.trim().replace(/\s+/g, ' ');
      if (block.length < 160) continue;
      if (paragraphs.has(block)) errors.push('Repeated paragraph in ' + paragraphs.get(block) + ' and ' + file);
      paragraphs.set(block, file);
    }
  }
  for (const [key, count] of Object.entries(totals)) {
    if (!Number.isSafeInteger(limits[key]) || count > limits[key]) errors.push(key + ': ' + count + ' exceeds ' + limits[key]);
  }
  return errors;
}

// Absolute ceilings allow small wording fixes without ratcheting at each run.
export const limits = {
  resourceHandoff: 780, uiScreenshots: 2400, uiExceptions: 3300, executionAll: 570,
  observeRun: 1650, claimRun: 1350, setupRun: 2700, writeRun: 1800, recoverRun: 1850,
  timedRun: 2350, allRunGuides: 4413,
  readiness: 610, coordination: 555, insights: 590, workerIntake: 660, workerResult: 600,
  dispatchEntry: 585, adoption: 450, handoff: 930, targetCheck: 730, serviceLaunch: 1200,
  fixtureSequence: 1770, recheckService: 1910, prepareAll: 1860,
  planning: 1450, sharedFix: 1250, continueDispatch: 900, issueStage: 800,
  discovery: 765, entry: 1240, dispatchCheck: 540, singleDispatch: 2160, allDispatch: 2460, service: 600,
  commonExecution: 380, round: 1260, reportFields: 820, data: 485,
  selection: 690, summaryCheck: 965, plan: 2570, dispatch: 2310,
  summary: 1480, paging: 545, launch: 3070, reuse: 1720, fixtures: 1540,
  engineering: 1500, apiSetup: 1900, database: 1800, databaseSetup: 2200,
  isolatedBrowser: 850, uiEvidence: 3550,
  api: 1700, browser: 330, ui: 2250, check: 2020, retention: 530,
  report: 1850, threeApiGroups: 9100,
};

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { base: { type: 'string' }, files: { type: 'boolean' }, changed: { type: 'boolean' } } });
  if (values.changed && !values.base) throw Error('--changed requires --base');
  const files = workspace();
  const meter = createMeter();
  const { totals, sizes } = measure(files, false, false, meter);
  if (values.files) for (const [file, size] of sizes) console.log(file, size.chars, size.tokens);
  const old = values.base && revision(values.base);
  const before = old && measure(old, !old.has(pathOf('parallel-assignment')), true, meter).totals;
  console.log('o200k_base', before ? 'base current delta%' : 'current');
  for (const [key, count] of Object.entries(totals)) {
    if (values.changed && before[key] === count) continue;
    if (!before) console.log(key, count);
    else if (!before[key]) console.log(key, before[key] ?? '-', count, 'n/a');
    else console.log(key, before[key], count, ((count / before[key] - 1) * 100).toFixed(1));
  }
  for (const error of checkPrompts(files, totals, limits)) {
    console.error(error);
    process.exitCode = 1;
  }
}
