import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scenarioGaps } from '../scripts/lib/scenario-gaps-cli.mjs';
import { compareCoverage } from '../scripts/lib/scenario-gaps.mjs';
import { parseExamples } from '../scripts/lib/scenario-examples.mjs';
import { scheduleRules } from '../../../experiments/pdd-schedule/coverage/rules.mjs';

const folder = fileURLToPath(new URL('../../bdd-scenario-audit/evals/fixtures/schedule/', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
const rejected = fs.readFileSync(path.join(folder, '01-rejected.feature'), 'utf8');
const accepted = fs.readFileSync(path.join(folder, '02-accepted.feature'), 'utf8');
const before = '      | BDD-甲 | 08:00 | 09:00 |';
const complete = accepted.trimEnd() + '\n' + before + '\n';
const rules = scheduleRules();

/** 只以記憶體副本變更內容，刻意允許多檔同時比對。 */
function inspect(files, requested = rules) {
  return compareCoverage(requested, files.flatMap((text, i) => parseExamples(text, i + '.feature')));
}

/** 每筆建議均可依實際輸入定位，不能靠例表排序。 */
function at(report, time) {
  return report.findings.find(item => item.values.開始 === time);
}

test('四筆 C# 基準已覆蓋，反方向相接只補 SC-02 一列，不產生產品結論', () => {
  const report = inspect([rejected, accepted]);
  assert.equal(report.grantsProof, false);
  assert.equal(report.productApproved, false);
  assert.deepEqual(report.counts, { covered: 4, missingInput: 1, missingAssertion: 0, missingFlow: 0, pending: 0 });
  const gap = at(report, '08:00');
  assert.equal(gap.status, 'missingInput');
  assert.deepEqual(gap.values, { 場地: 'BDD-甲', 開始: '08:00', 結束: '09:00' });
  assert.equal(gap.targets[0].id, 'SC-02');
  assert.equal(gap.targets[0].feature, '1.feature');
  assert.ok(gap.source && gap.fault && gap.priorityReason);
  assert.deepEqual(gap.then, ['新增成功', '透過 API 查詢，只有 BDD-甲 新增 08:00 至 09:00 一筆，BDD-甲的原時段未變']);
  assert.equal(at(report, '08:30').targets[0].id, 'SC-01');
  assert.equal(at(report, '08:30').targets[0].rowLine, 18);
  assert.deepEqual(at(report, '10:00').targets[0].assertionLines, [13, 14]);
  assert.equal(at(report, '09:00').status, 'covered');
  assert.equal(inspect([complete, rejected]).counts.covered, 5);
});

for (const [format, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(format + ' 抽掉一列只建議補回該列，打亂例表或跨檔重複不增加缺口', () => {
    const moved = complete.replace(/\r?\n/g, eol).replace(/.*BDD-甲 \| 10:00.*\r?\n/, '');
    const report = inspect([moved, rejected]);
    assert.equal(at(report, '10:00').status, 'missingInput');
    assert.equal(report.counts.covered, 4);
    const extra = accepted.replace('SC-02', 'SC-03');
    const all = inspect([moved, extra, rejected]);
    assert.equal(all.findings.length, 5);
    assert.equal(all.counts.covered, 5);
    assert.equal(at(all, '09:00').targets.length, 2);
  });

  test(format + ' 漏掉拒絕後的查回斷言不以新時段補救，分散的部分證據不能合併', () => {
    const missing = rejected.replace(/\r?\n/g, eol).replace(/.*而且.*\r?\n/, '');
    const result = inspect([missing, complete]);
    assert.equal(result.counts.missingAssertion, 2);
    assert.deepEqual(at(result, '08:30').missing, ['透過 API 查詢，BDD-甲仍只有原時段，BDD-乙仍為空']);
    const other = rejected.replace('SC-01', 'SC-03').replace(/那麼 拒絕新增\s+而且/, '那麼');
    assert.notEqual(at(inspect([missing, other, complete]), '08:30').status, 'covered');
    assert.equal(inspect([complete]).counts.missingFlow, 2);
    assert.equal(inspect([rejected.replace('有權人', '訪客'), complete]).counts.missingFlow, 2);
  });
}

test('規則不確定、同一輸入需求矛盾及例表無法解析時不得自動結案', () => {
  const first = rules[0];
  const against = { ...first, source: '相反需求', then: ['相反結果'] };
  const report = inspect([rejected], [first, against]);
  assert.ok(report.findings.every(item => item.status === 'pending'));
  assert.ok(JSON.stringify(report).includes('相反需求'));
  assert.equal(inspect([rejected], [{ ...first, question: '尚未確認' }]).counts.pending, 1);
  for (const bad of [accepted.replace('開始 | 結束', '開始 | 開始'), accepted.replace('10:00 | 11:00', '10:00'),
    accepted.replace('<開始>', '<不存在>'), accepted.replace('@SC-02', '@無編號'), accepted + '\n"""']) {
    const result = inspect([rejected, bad]);
    assert.ok(result.unchecked.length);
    assert.equal(at(result, '08:00').status, 'pending');
  }
});

test('背景、多張例表、步驟階段、明確的普通場景與中英文關鍵字', () => {
  const file = '功能: 訂單\n背景:\n  假設 有訂單\n@OR-01\n場景大綱: 查看\n  當 <角色> 查看\n' +
    '  那麼 <結果>\n例子: A\n|角色|結果|\n|主管|顯示|\n例子: B\n|結果|角色|\n|隱藏|訪客|';
  const rule = { source: '需求第 1 項', fault: '越權', priorityReason: '敏感資料',
    given: ['有訂單'], when: ['訪客 查看'], then: ['隱藏'] };
  const result = inspect([file], [rule]);
  assert.equal(result.counts.covered, 1);
  assert.equal(result.findings[0].targets[0].rowLine, 13);
  const plain = 'Feature: Orders\n@OR-02\nScenario: View\nGiven 有訂單\nWhen 訪客 查看\nThen 隱藏';
  assert.equal(inspect([plain], [rule]).counts.covered, 1);
  assert.equal(inspect([plain.replace('Then 隱藏', 'And 隱藏')], [rule]).counts.covered, 0);
});

/** 從真實插件入口讀規則，禁止自動改寫待驗目錄。 */
function run(args, input = JSON.stringify({ contractVersion: 1, rules })) {
  return spawnSync(process.execPath, [cli, 'scenario-gaps', '--rules', '-', ...args], { input, encoding: 'utf8' });
}

test('CLI 跨檔輸出唯讀 JSON，模組內補齊後無缺口，規則或範圍不合法即停止', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-gaps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '.bdd/modules/portal/schedule');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), '---\nprefix: SC\npaths:\n  - src/**\n---\n');
  fs.writeFileSync(path.join(dir, '01.feature'), rejected);
  fs.writeFileSync(path.join(dir, '02.feature'), accepted);
  const first = run(['--dir', dir]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).counts.missingInput, 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['01.feature', '02.feature', 'MODULE.md']);
  assert.equal(fs.readFileSync(path.join(dir, '02.feature'), 'utf8'), accepted);
  fs.writeFileSync(path.join(dir, '02.feature'), complete);
  const second = run(['--repo', root, '--module', 'portal/schedule']);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).counts.covered, 5);
  assert.equal(run(['--dir', dir], '{"contractVersion":1,"rules":[]}').status, 2);
  assert.equal(run(['--repo', root, '--module', '../outside']).status, 2);
  assert.equal(run(['--dir', root]).status, 2);
});

test('同樣的輸入但結果互斥，或範圍有未支援段落，保留疑問與可追查位置', () => {
  const mismatch = accepted.replace('新增成功', '拒絕新增');
  const report = inspect([rejected, complete, mismatch]);
  assert.equal(at(report, '10:00').status, 'pending');
  assert.equal(at(report, '10:00').targets.length, 2);
  const invalid = inspect([accepted, '功能: 未定\n背景:\n 假設 重複\n背景:\n 假設 X\n@XX-01\n場景: X\n當 申請\n那麼 成功']);
  assert.equal(invalid.unchecked[0].feature, '1.feature');
  assert.equal(at(invalid, '08:30').status, 'pending');
});

test('同名 ID 按檔案定位，不能用 UI 標籤代認 API，例表空值與跳脫保留原意', () => {
  const other = accepted.replace('@SC-02', '@SC-01').replace('@API', '@UI').replace('@API', '@UI');
  assert.equal(inspect([rejected, other]).counts.missingFlow, 3);
  const report = inspect([rejected, accepted.replace('@SC-02', '@SC-01')]);
  assert.equal(at(report, '09:00').targets[0].feature, '1.feature');
  assert.equal(at(report, '08:30').targets[0].feature, '0.feature');
  const [row] = parseExamples('功能: 文字\n@AB-01\n場景大綱: 送出\n當 輸入「<值>」\n那麼 顯示「<結果>」\n例子:\n|值|結果|\n| |a\\|b|', 'input.feature');
  assert.deepEqual(row.when, ['輸入「」']);
  assert.deepEqual(row.then, ['顯示「a|b」']);
});

test('格式不合法、重複規則鍵或外加證據分類不能影響結論', () => {
  assert.throws(() => inspect([accepted], [{ ...rules[0], grantsProof: true }]));
  assert.throws(() => inspect([accepted], [{ ...rules[0], values: {} }]));
  const json = JSON.stringify({ contractVersion: 1, rules });
  assert.equal(run(['--dir', folder], json.replace('"rules":', '"rules":[],"rules":')).status, 2);
  assert.equal(run(['--dir', folder], json.replace('"fault":', '"fault":"錯誤","fault":')).status, 2);
});

test('例表中多餘但未使用的輸入不能用來宣稱已覆蓋', () => {
  const bad = accepted.replaceAll('<場地>', 'BDD-甲');
  assert.ok(inspect([bad]).unchecked.length);
});

test('規則檔可直接使用，缺少模組、連結或非 UTF-8 都須明確拒絕', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'rules.json');
  fs.writeFileSync(file, JSON.stringify({ contractVersion: 1, rules }, null, 2));
  const output = spawnSync(process.execPath, [cli, 'scenario-gaps', '--rules', file, '--dir', folder], { encoding: 'utf8' });
  assert.equal(output.status, 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).counts.missingInput, 1);
  assert.equal(run(['--repo', root, '--module', 'missing']).status, 2);
  fs.writeFileSync(path.join(root, 'invalid.feature'), Buffer.from([255]));
  assert.equal(run(['--dir', root]).status, 2);
  const link = path.join(root, 'linked');
  fs.symlinkSync(folder, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(run(['--dir', link]).status, 2);
});
test('相同首句不代表後續查回相容，跨檔、同列與補列大綱均保留疑問', () => {
  const extra = accepted.replace('@SC-02', '@SC-03').replace('例子:', '而且 舊排程遭到刪除\n    例子:');
  for (const files of [[rejected, extra], [rejected, accepted, extra], [extra, accepted, rejected]]) {
    const report = inspect(files);
    assert.equal(report.counts.covered, 2);
    assert.equal(report.counts.pending, 3);
    assert.equal(at(report, '08:00').status, 'pending');
    assert.ok(at(report, '08:00').targets.some(row => row.id === 'SC-03'));
    assert.equal(at(report, '10:00').status, 'pending');
  }
  const different = rejected.replace('SC-01', 'SC-03').replace(/而且 .+/, '而且 查回發現多一筆');
  assert.equal(inspect([rejected, different, complete]).counts.pending, 2);
});

test('讀取 MODULE.md 前須逐層排除大小寫歧義，支援根模組', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-module-gaps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, '.bdd/modules');
  const dir = path.join(base, 'portal', 'schedule');
  fs.mkdirSync(dir, { recursive: true });
  for (const folder of [base, dir]) {
    fs.writeFileSync(path.join(folder, 'MODULE.md'), '---\nprefix: SC\npaths:\n  - src/**\n---\n');
    fs.writeFileSync(path.join(folder, '01.feature'), rejected);
  }
  const file = path.join(root, 'rules.json');
  fs.writeFileSync(file, JSON.stringify({ contractVersion: 1, rules }));
  const args = ['--repo', root, '--module', 'portal/schedule', '--rules', file];
  // 在不區分大小寫的檔案系統也要實際測到索引前的拒絕。
  const list = fs.readdirSync;
  const mock = t.mock.method(fs, 'readdirSync', (parent, ...rest) => {
    const entries = list(parent, ...rest);
    if (parent !== base || rest[0]?.withFileTypes) return entries;
    return [...entries, 'PORTAL'];
  });
  await assert.rejects(scenarioGaps(args), /大小寫/);
  mock.mock.restore();
  assert.equal(run(['--repo', root, '--module', '.']).status, 0);
  if (!fs.existsSync(path.join(base, 'PORTAL'))) {
    fs.mkdirSync(path.join(base, 'PORTAL'));
    assert.equal(run(['--repo', root, '--module', 'portal/schedule']).status, 2);
  }
});

const search = '功能: 查詢\n@OR-01 @UI\n場景: 分頁\n假設 N 大於 20\n當 查詢清單\n那麼 第 1 / 2 頁\n當 下一頁\n那麼 第 2 / 2 頁\n而且 保留條件';
const page = { source: '規格', fault: '漏列', priorityReason: '清單', given: ['N 大於 20'],
  rounds: [{ when: ['查詢清單'], then: ['第 1 / 2 頁'] }, { when: ['下一頁'], then: ['第 2 / 2 頁', '保留條件'] }] };

test('多輪逐輪定位，不能攤平、挪用斷言或忽略前置', () => {
  const [hit] = inspect([search], [page]).findings;
  assert.equal(hit.status, 'covered');
  assert.deepEqual(hit.targets[0].rounds[1], { whenLines: [7], assertionLines: [8, 9] });
  const [gap] = inspect([search.split('\n而且')[0]], [page]).findings;
  assert.equal(gap.status, 'missingAssertion');
  assert.deepEqual(gap.missingRounds, [{ round: 2, missing: ['保留條件'] }]);
  assert.equal(inspect([search.replace('當 下一頁', '而且 保留條件\n當 下一頁').replace(/\n而且 保留條件$/, '')], [page]).counts.pending, 1);
  const { rounds, ...base } = page;
  assert.equal(inspect([search], [{ ...base, when: rounds.flatMap(r => r.when), then: rounds.flatMap(r => r.then) }]).counts.covered, 0);
  assert.throws(() => inspect([search], [{ ...page, when: ['下一頁'] }]));
  assert.throws(() => inspect([search], [{ ...page, rounds: [{ ...rounds[0], grantsProof: true }] }]));
  assert.equal(inspect([search.replace('當 下一頁', '假設 下一頁')], [page]).unchecked.length, 1);
});

test('多輪例表同列展開，同義只提示待確認，不能改寫引號內輸入', () => {
  const outline = search.replace('場景:', '場景大綱:').replace('清單', '「<字>」') + '\n例子:\n|字|\n|甲|';
  const rule = { ...page, values: { 字: '甲' }, rounds: [{ ...page.rounds[0], when: ['查詢「<字>」'] }, page.rounds[1]] };
  assert.equal(inspect([outline], [rule]).counts.covered, 1);
  assert.equal(inspect([outline], [{ ...rule, values: { 字: '乙' } }]).counts.missingInput, 1);
  assert.equal(inspect([outline.replace('當 查詢', '當 搜尋')], [rule]).counts.pending, 1);
  assert.equal(inspect([outline.replace('|甲|', '|搜尋|')], [{ ...rule, values: { 字: '查詢' } }]).counts.missingInput, 1);
});

test('分頁、組合與歷史提示不併入規則數，跨檔改名保留覆蓋', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = path.join(dir, 'old');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'old.feature'), search.replace('OR-01', 'OR-02') + '\n@OR-03\n場景: 舊\n當 篩選\n那麼 無資料');
  const pair = '\n@OR-04 @API\n場景: 交集\n當 以名稱「甲」且分類「乙」查詢\n那麼 totalCount 為 1\n當 以名稱「丙」且分類「乙」查詢\n那麼 totalCount 為 0';
  const file = path.join(dir, 'current.feature');
  /** 透過 CLI 核對獨立快照。 */
  function check(body) {
    fs.writeFileSync(file, body);
    const result = run(['--dir', dir, '--baseline-dir', old], JSON.stringify({ contractVersion: 1, rules: [page] }));
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const report = check(search + pair);
  assert.equal(report.counts.covered, 1);
  assert.deepEqual(report.history.changes.map(item => item.previous.id), ['OR-03']);
  assert.deepEqual(report.hints.map(item => item.kind).sort(), ['combination', 'pageBound', 'previousPage']);
  assert.equal(report.hints.find(h => h.kind === 'combination').condition, 2);
  const fixed = search.replace('N 大於 20', 'N 等於 23') + '\n當 上一頁\n那麼 保留條件' +
    pair + '\n當 以名稱「甲」且分類「丁」查詢\n那麼 totalCount 為 0';
  assert.deepEqual(check(fixed).hints, []);
  assert.equal(report.grantsProof, false);
  assert.equal(report.productApproved, false);
});

test('跨輪結果不可對調，最後一輪缺斷言可定位，同義不跨前置或手段', () => {
  const switched = search.replace('1 / 2', '3 / 2').replace('2 / 2', '1 / 2').replace('3 / 2', '2 / 2');
  assert.equal(inspect([switched], [page]).counts.pending, 1);
  const last = inspect([search.split('\n那麼 第 2')[0]], [page]);
  assert.deepEqual(last.findings[0].missingRounds, [{ round: 2, missing: page.rounds[1].then }]);
  const near = search.replace('當 查詢', '當 搜尋');
  assert.equal(inspect([near], [{ ...page, method: 'API' }]).counts.missingFlow, 1);
  assert.equal(inspect([near], [{ ...page, given: [] }]).counts.missingFlow, 1);
  assert.equal(inspect([near, search], [page]).counts.pending, 1);
  assert.equal(inspect([search.replace('當 查詢清單', '當 查詢清單\n並且 選日期')], [page]).counts.covered, 0);
});

test('歷史同編號替換條件要提示，兩端未解析不當成完整，矛盾零筆不算反向對照', async () => {
  const { compareHistory, reviewHints } = await import('../scripts/lib/scenario-review.mjs');
  const old = parseExamples(search, 'a.feature');
  const current = parseExamples(search.replace('查詢清單', '查詢明細'), 'b.feature');
  const issue = { feature: 'c.feature', reason: '無法解析', line: 1 };
  const report = compareHistory([...old, issue], current);
  assert.equal(report.changes[0].sameId.feature, 'b.feature');
  assert.equal(report.changes[0].status, 'pending');
  assert.deepEqual(report.unchecked, [issue]);
  assert.equal(compareHistory(old, [issue]).incomplete, true);
  assert.deepEqual(compareHistory(old, [...current, ...old]).changes, []);
  const pair = '功能: 篩選\n@OR-04 @API\n場景: 交集\n當 以名稱「甲」且分類「乙」查詢\n那麼 totalCount 為 1\n當 以名稱「甲」且分類「乙」查詢\n那麼 totalCount 為 0';
  assert.deepEqual(reviewHints(parseExamples(pair, 'a.feature')).map(h => h.condition), [1, 2]);
});

test('同一組合的筆數互相矛盾，不得用來消除其他輸入的反向提示', async () => {
  const { reviewHints } = await import('../scripts/lib/scenario-review.mjs');
  const text = '功能: 篩選\n@OR-01 @API\n場景: 組合\n當 以名稱「甲」且分類「乙」查詢\n那麼 totalCount 為 1' +
    '\n當 以名稱「丙」且分類「乙」查詢\n那麼 totalCount 為 0\n當 以名稱「丙」且分類「乙」查詢\n那麼 totalCount 為 1';
  const hints = reviewHints(parseExamples(text, 'a.feature'));
  assert.deepEqual(hints.filter(h => h.round === 1).map(h => h.condition), [1, 2]);
});

test('拒絕非查詢與多餘條件，歷史提示不回顯舊步驟', async () => {
  const { reviewHints, compareHistory } = await import('../scripts/lib/scenario-review.mjs');
  for (const suffix of ['刪除', '查詢'.repeat(16000) + '「額外」']) {
    const input = '功能: 篩選\n@OR-01 @API\n場景: 組合\n當 以名稱「甲」且分類「乙」' + suffix + '\n那麼 totalCount 為 1';
    const rows = parseExamples(input, 'a.feature');
    assert.equal(rows[0].reason, undefined);
    assert.deepEqual(reviewHints(rows), []);
  }
  const old = parseExamples(search.replace('下一頁', 'SYNTHETIC-OLD-VALUE'), 'old.feature');
  const report = compareHistory(old, parseExamples(search, 'new.feature'));
  assert.equal(report.changes.length, 1);
  assert.ok(!JSON.stringify(report).includes('SYNTHETIC-OLD-VALUE'));
});

test('5D-1 背景或前置條件可直接觀察，不能借給有操作的規則', () => {
  const text = '功能: 抽屜\n背景:\n假設 已打開\n@AB-01\n場景: 標題\n那麼 標題可見';
  const rule = { source: '觀察', fault: '缺字', priorityReason: '可見', given: ['已打開'], when: [], then: ['標題可見'] };
  const row = parseExamples(text, 'a.feature')[0];
  assert.deepEqual(row.roundLines, [{ whenLines: [], assertionLines: [6] }]);
  assert.equal(inspect([text], [rule]).counts.covered, 1);
  assert.equal(inspect([text], [{ ...rule, when: ['重新整理'] }]).counts.missingFlow, 1);
  assert.throws(() => inspect([text], [{ ...rule, given: [] }]));
  for (const invalid of [text.replace('假設 已打開', ''), text + '\n假設 回到首頁']) {
    assert.ok(parseExamples(invalid, 'a.feature')[0].reason);
  }
});

test('5D-1 共用斷言按輪合併，例表依具體輸入去重並保留全部規則索引', () => {
  const text = '功能: 抽屜\n@AB-01\n場景大綱: 新增\n當 輸入<值>\n那麼 拒絕\n當 重讀\n那麼 仍拒絕\n例子:\n|值|\n|4|\n| |';
  const requested = ['4', ''].map(值 => ({ source: '分鐘', priorityReason: '安全', fault: '誤寫', given: [],
    rounds: [{ when: ['輸入<值>'], then: ['拒絕', '筆數不變'] }, { when: ['重讀'], then: ['仍拒絕', '筆數不變'] }], values: { 值 } }));
  const { repairs } = inspect([text], requested);
  assert.deepEqual(repairs.map(r => [r.action, r.round, r.assertion, r.members]), [
    ['addAssertion', 1, '筆數不變', [0, 1]], ['addAssertion', 2, '筆數不變', [0, 1]],
  ]);
  const filled = text.replaceAll('拒絕', '拒絕\n而且 筆數不變');
  const other = ['2', '2', '3'].map(值 => ({ ...requested[0], values: { 值 } }));
  assert.deepEqual(inspect([filled], other).repairs.map(r => [r.action, r.members]), [
    ['addRow', [0, 1]], ['addRow', [2]],
  ]);
  assert.deepEqual(inspect([filled, filled], other).repairs, []);
  assert.deepEqual(inspect([filled], requested).repairs, []);
});


test('5D-1 初始觀察、刪除及重整各自保留輪次，不能借用後輪結果', () => {
  const text = '功能: 抽屜\n@AB-02\n場景: 刪除\n假設 已有資料\n那麼 按鈕可見\n當 刪除\n那麼 消失\n當 重整\n那麼 仍不存在';
  const rounds = [{ when: [], then: ['按鈕可見', '仍不存在'] },
    { when: ['刪除'], then: ['消失'] }, { when: ['重整'], then: ['仍不存在'] }];
  const rule = { source: '刪除', fault: '遺漏', priorityReason: '查回', given: ['已有資料'], rounds };
  const row = parseExamples(text, 'a.feature')[0];
  assert.deepEqual(row.roundLines?.map(r => r.whenLines), [[], [6], [8]]);
  assert.deepEqual(inspect([text], [rule]).findings[0].missingRounds, [{ round: 1, missing: ['仍不存在'] }]);
  assert.throws(() => inspect([text], [{ ...rule, given: [] }]));
  assert.throws(() => inspect([text], [{ ...rule, rounds: [rounds[1], rounds[0]] }]));
});

test('5D-1 兩個情境同樣缺少斷言，交換順序也不可任選修補位置', () => {
  const first = '功能: 新增\n@AB-01\n場景: 送出\n當 新增\n那麼 拒絕';
  const second = first.replace('AB-01', 'AB-02');
  const rule = { source: '新增', fault: '誤寫', priorityReason: '安全', given: [], when: ['新增'], then: ['拒絕', '筆數不變'] };
  for (const files of [[first, second], [second, first]]) {
    const result = inspect(files, [rule]);
    assert.equal(result.findings[0].status, 'pending');
    assert.deepEqual(result.findings[0].targets.map(t => t.id).sort(), ['AB-01', 'AB-02']);
    assert.deepEqual(result.repairs, []);
  }
});

test('5E 無規則盤點僅列位置與歷史提示，不回顯步驟或宣告覆蓋', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdd-inventory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'check.feature'), [
    '功能: 盤點', '@AB-01', '場景大綱: 查詢', '假設 已開啟', '那麼 顯示<值>',
    '例子:', '|值|', '|PRIVATE-VALUE|', '|2|', '@AB-02', '場景: 未知', '未支援 PRIVATE-VALUE',
  ].join('\n'));
  const run = args => spawnSync(process.execPath, [cli, 'scenario-gaps', '--dir', root, ...args], { encoding: 'utf8' });
  const result = run(['--inventory', '--baseline-dir', folder]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /PRIVATE-VALUE/);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.inventory, { scenarios: 1, examples: 2, observations: 2 });
  assert.equal(report.unchecked.length, 1);
  assert.ok(report.history.changes.length);
  assert.equal(report.counts, undefined);
  assert.equal(report.grantsProof, false);
  assert.equal(report.productApproved, false);
  for (const args of [[], ['--inventory', '--rules', '-'], ['--inventory', '--rules='], ['--inventory', '--dir', root]]) {
    assert.equal(run(args).status, 2);
  }
});
