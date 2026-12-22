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
