import { isDeepStrictEqual as same } from 'node:util';
import { readCanonicalJson, requireEvidence as check, sha256 } from './pdd-input.mjs';

// 只接受 0.0.14 的排程範例。文字日誌沒有穩定的機器介面，
// 以兩輪皆相同的完整紀錄指紋限制已審格式，避免擷取單行成功訊息放行。
const transcripts = {
  'logs/backend.log': '6e1fc06698b240c91e9203d5ec86bac7581c0845275b909904c026b19972ac36',
  'logs/report.log': 'f3d043bd19b143dceb04eb3a83809fa09dca9f1246565ecfb74c7439c2b8566f',
  'logs/ci.log': 'e9c11848658e8f95b6196699430771d5b5b98e11730bdedf8745eb900c3b4f57',
  'logs/il.log': 'b7cbb2dfd0b9fc1d948cfc4f4c609c6174c8dc560a1ceb1b583ddf01288c2aab',
  'logs/controls.log': '11cfdb6e266b30e38d61804ecbfc026a4a9a1f6fd374dc254906bd1f30853e9a',
  'logs/runtime.log': '257ef9d235c034d0b149eeb49ba33a844266068380f15f42e575e3230d43ce51',
  'logs/domain.log': 'ff244b0b1a95ed3af8f7b194418277231d9cce85a490c92025a8171a828406fe',
  'controls/start-only/report.log': '1f5040aa97de73e3d9a0bc685941f83df7b90ba7a7ba568e531120c0de631aeb',
  'controls/closed/report.log': '6a56e063293233043212b3a857931d80996801e72daab13328a55821a95fe5e7',
  'controls/other-venue/report.log': '3d93bc264cd9c445d23756a5788d53402ccc8758244e9f9e038f5a5c2dd6a73c',
  'controls/weak/report.log': '7a4913a0982c2134739ab658183af8ca70b5e79b7e94fbf193e9c47db05134c0',
  'final.log': 'dba8f92ee415cf899c5abd9669f38a7c9251685d82431d50760dee9c9698309e',
};
const checks = {
  spec: 'a86b69eaf62e6891e63551f0a7e6027468347676d762125337760a7aa05f5a45',
  code: '63000f47d390099ffa92f1ae5e71a0abbb35f54c069a831255c640f10a2e9cd7',
  domain: '131b401aacf81e33c971fd9fe44bf9fbef449ebef6ec729b2dacf69afd76143f',
};
const unit = 'HasConflict';
const thresholds = {
  mutationScore: 1, equivalentShare: 0.2, timeoutShare: 0.1, unviableShare: 0.5,
  mutants: { spec: 10, model: 20, code: 20 }, differentialCases: 1000, replayCases: 100, coverage: 80,
};
const survivingSites = ['relational@7:18', 'logical@7:22', 'relational@7:27']
  .map(site => 'src/Schedule.cs:' + site);
// 兩組原件分開釘選。不可從分數、摘要或待驗 JSON 推斷要套用哪一組。
const historical = {
  transcripts, survivingSites, codeCount: 4,
  codeSites: 'f89965538130e67e155275596ba6e4373a2c95861e154ede366cc3d8a120c92b',
};
const trial = {
  transcripts: {
    ...transcripts,
    'controls/start-only/report.log': '59ad38de79c0a7054de25cc2ccb633257ff86dd7a41071734a51673f0e9cab2f',
    'controls/closed/report.log': '5cd48e02d8d0b0514d80b951b8ac6589308927c65e2bc316705fc3270a82c90a',
    'controls/other-venue/report.log': 'c8c165eac00ef75258778c41eed003fa853d777954661364f5c24ad3fdab0f55',
    'final.log': '510ed4bbe33209a47f1f3635e4efde820e793d3a683d3461e458fb165e531e4c',
  },
  survivingSites: [], codeCount: 6,
  codeSites: '9b9ae63f5df29196955820274cde139b9c8327ed05fcc23028272d87ab7de4e6',
};
const modules = ['Func_CommonMinute_Check', 'Func_ScheduleSpots_Examples', 'Func_Schedule_HasConflict', 'TranslationErrors'];

/** 列出必讀原件，排除初次冷啟動與其他實驗結果。 */
export const pulseFiles = ['environment.log', ...Object.keys(transcripts),
  ...Object.keys(checks).flatMap(key => ['logs/' + key + '.json', 'logs/gate-' + key + '.json'])];

/** 比對工具、指定提交、驗證目標、信任與完整執行紀錄，回傳本輪暫存目錄識別。 */
function checkRun(files, revision, profile) {
  const env = files.get('environment.log').split('\n');
  check(env[0] === 'x86_64' && env[1] === 'v24.24.0' && env[2] === 'pdd-kit 0.0.14', 'tool-version');
  check(env[3] === revision, profile === trial && !files.has('checkout.json') ? 'tree' : 'commit');
  check(sha256(env.slice(4, 8).join('\n')) === 'dc436ac4f1e0d817a6ea0d1a8d8b7752d46ea15e85626966ad0406ac55ffd63c', 'tool-digests');
  const root = /^Evidence: (\/tmp\/tmp\.\w{10})\n/.exec(files.get('final.log'))?.[1];
  check(root, 'run-root');
  const ci = files.get('logs/ci.log').split('\n');
  const report = files.get('logs/report.log').split('\n');
  for (const module of modules) {
    check(ci.includes('Verified module: ' + module) && report.includes('F* says: Verified module: ' + module), 'proof-target');
  }
  check(ci.includes('trust account: justified') && report.includes('palcs reports no diagnostic.'), 'trust');
  for (const [name, digest] of Object.entries(profile.transcripts)) {
    const raw = files.get(name);
    check(!/^(?:timeout|timed out)\b/im.test(raw), 'timeout', 'BLOCKED');
    // CI 有自己的編譯目錄。其餘紀錄的來源路徑須與本輪完全一致。
    const directory = name === 'logs/ci.log' ? /\/tmp\/tmp\.\w{10}/.exec(raw)?.[0] : root;
    check(directory, 'ci-root');
    let normalized = raw.replaceAll(directory, 'RUN');
    const scratch = /pdd-kit-pulse-csharp-report-\w{6}/.exec(raw)?.[0];
    if (scratch) normalized = normalized.replaceAll(scratch, 'REPORT');
    if (name === 'final.log') normalized = normalized.replaceAll(/\d+ ms unmutated/g, 'MS');
    check(sha256(normalized) === digest, 'transcript:' + name);
  }
  return root;
}

/** 僅接受原生 UTC 毫秒時間，排除型別轉換、推定時區與不存在的日期。 */
function timestamp(value) {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value), 'time-format');
  const time = Date.parse(value);
  check(Number.isFinite(time) && new Date(time).toISOString() === value, 'time-format');
  return time;
}

/** 比對變異輸入及每個位置的修改前後值，不能只看總分。 */
function checkMutation(name, report, inputs, root, profile) {
  check(same(Object.keys(report), ['schema', 'kind', 'root', 'files', 'inputs', 'check', 'seed', 'available',
    'generated', 'killed', 'timed_out', 'unviable', 'partial', 'planned', 'cached', 'jobs', 'mutants',
    'started', 'finished']), 'mutation-format');
  const isCode = name === 'code';
  const count = isCode ? profile.codeCount : 9;
  const open = name === 'spec' ? profile.survivingSites : [];
  const source = { path: 'src/Schedule.cs', sha256: inputs['src/Schedule.cs'] };
  const extra = ['src/ScheduleSpots.cs'];
  if (name === 'domain') extra.push('probes/OutsideDomain.cs', 'check-domain.mjs');
  const expected = isCode ? [source] : extra.map(path => ({ path, sha256: inputs[path] }));
  check(report.schema === 'pdd-kit/mutation-report/v2' && report.kind === (isCode ? 'code' : 'spec') &&
    report.root === root + '/trial' && same(report.files, [source]) && same(report.inputs, expected), 'mutation-input');
  check(sha256(report.check) === checks[name] && report.seed === 'pdd-kit' && report.jobs === 4, 'mutation-command');
  check(!report.timed_out && !report.partial && !report.unviable &&
    !report.mutants.some(m => ['timeout', 'unviable', 'error'].includes(m.outcome)), 'incomplete', 'BLOCKED');
  check(report.timed_out === 0 && report.unviable === 0 && report.partial === false && report.cached === 0 &&
    report.available === count && report.generated === count && report.planned === count &&
    report.mutants.length === count && report.killed === count - open.length, 'mutation-count');
  const sites = report.mutants.map(({ outcome, ...site }) => {
    check(outcome === (open.includes(site.id) ? 'survived' : 'killed'), 'mutation-outcome');
    return site;
  });
  const fingerprint = isCode ? profile.codeSites
    : '295320e73574cd8b0193170a7eaab6d407ed7d4b42b6bbe025e575363b9ad529';
  check(sha256(JSON.stringify(sites)) === fingerprint, 'mutation-sites');
}

/** 交叉檢查品質判定與原生變異明細，保留規格對照組的三個存活變異。 */
function checkGate(name, gate, report, root) {
  check(same(Object.keys(gate), ['schema', 'unit', 'phase', 'relation', 'thresholds', 'reports', 'status',
    'pass', 'units', 'gaps', 'problems', 'pending', 'survivors', 'mutation', 'differential', 'summary',
    'judged']), 'gate-format');
  const { kind, generated, killed } = report;
  const survived = generated - killed;
  const reports = [root + '/logs/' + name + '.json'];
  const status = survived ? 'fail' : 'pass';
  check(gate.schema === 'pdd-kit/spec-quality-gate/v1' && gate.relation === 'in-place' &&
    gate.unit === unit && same(gate.units, [unit]) && same(gate.reports, reports) &&
    gate.phase === (name === 'code' ? 'prove' : 'plan'), 'gate-target');
  check(same(gate.pending, []), 'pending', 'BLOCKED');
  check(same(gate.problems, []) && gate.pass === !survived && gate.status === status &&
    same(gate.thresholds, thresholds) && same(gate.differential, []), 'gate-result');
  check(same(gate.mutation, [{ unit, kind, reports, available: generated, generated, killed, unviable: 0,
    timedOut: 0, survived, equivalent: 0, score: killed / generated }]), 'gate-count');
  const survivors = report.mutants.filter(m => m.outcome === 'survived');
  check(same(gate.survivors, survivors.map(mutant => ({
    key: mutant.id + '#' + report.files[0].sha256.slice(0, 12), unit, kind, mutant,
    check: report.check, status: 'open', reason: '',
  }))), 'gate-survivors');
  check(survived ? sha256(JSON.stringify(gate.gaps)) === '57aa2fce869a7e30d4ead634c911b5da151bfef3fafeedf5fa9f01b7fa20da6b'
    : same(gate.gaps, []), 'gate-gaps');
  const score = Math.round(killed / generated * 100);
  const summary = unit + ': ' + kind + ' mutants: ' + killed + ' of ' + generated + ' killed, ' +
    (survived ? survived + ' survived, ' : '') + 'score ' + score + '%';
  check(same(gate.summary, [summary]), 'gate-summary');
  return { status, killed, generated };
}

/** 逐輪核對三組結果及時間先後。僅回傳結構化摘要，不轉述原始命令。 */
function comparePulse(files, revision, inputs, profile) {
  const root = checkRun(files, revision, profile);
  const gates = {};
  let previous = 0;
  for (const name of Object.keys(checks)) {
    const report = readCanonicalJson(files.get('logs/' + name + '.json'));
    const gate = readCanonicalJson(files.get('logs/gate-' + name + '.json'));
    checkMutation(name, report, inputs, root, profile);
    gates[name] = checkGate(name, gate, report, root);
    const start = timestamp(report.started), end = timestamp(report.finished), judged = timestamp(gate.judged);
    check(previous <= start && start <= end && end <= judged, 'run-order');
    previous = judged;
  }
  return gates;
}

/** 3B 僅重播原生規格仍有三個存活變異的歷史樣本。 */
export function checkPulse(files, commit, inputs) {
  return comparePulse(files, commit, inputs, historical);
}

/** 3C-1 用本機索引樹或受測提交核對原件，僅接受九個規格與六個程式位置全部攔截。 */
export function checkTrialPulse(files, revision, inputs) {
  return comparePulse(files, revision, inputs, trial);
}
