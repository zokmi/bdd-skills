import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { moduleIndex } from '../scripts/lib/module-index.mjs';
import { lint } from '../scripts/lib/module-lint.mjs';
import { properties } from '../scripts/lib/design-region.mjs';

const spec = { id: 'UI-01', source: 'mock.html', version: 'v1', screen: '清單', state: '預設',
  viewport: { width: 960, height: 720 }, prototype: { region: 'main', ready: 'h2' },
  implementation: { region: 'article', ready: 'h2' } };
const element = { role: 'heading', text: '項目', locator: 'h2', box: { x: 0, y: 0, width: 100, height: 30 },
  order: 0, level: 2, depth: 0, control: '', style: Object.fromEntries(properties.map(key => [key, '18px'])), excluded: false };
const scenario = '# 依據 UI-01\n@AA-01 @UI @UI流程 @樣式驗證 @#11\n場景：項目\n那麼 標題字級為 18px';
const manifest = '---\nprefix: AA\npaths: src/**\n---\n';

/** 建立並自動清理獨立的模組目錄。 */
function fixture(t, feature = scenario, note = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'design-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '.bdd/modules/catalog');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'MODULE.md'), manifest + note);
  fs.writeFileSync(path.join(dir, 'view.feature'), feature);
  return root;
}

test('漏標警告限於同一情境的設計依據及樣式斷言', t => {
  const source = scenario.replace('@樣式驗證 ', '') +
    '\n# 設計稿\n@AA-02 @UI @UI流程 @#11\n場景：文案\n那麼 顯示「項目」' +
    '\n@AA-03 @UI @UI流程 @#11\n場景：無稿\n那麼 寬度為 20px';
  const problems = lint(moduleIndex(fixture(t, source)));
  assert.deepEqual(problems.map(p => [p.rule, p.line]), [['missing-style-tag', 3]]);
});

test('無設計專案可略過，引用稿件卻未提供規格時 CLI 非零退出', t => {
  const cli = fileURLToPath(new URL('../scripts/design-check.mjs', import.meta.url));
  for (const [source, expected] of [['場景：查詢\n那麼 顯示待確認', 'PASS'], [scenario, 'INCOMPLETE']]) {
    const result = spawnSync(process.execPath, [cli, fixture(t, source)], { encoding: 'utf8' });
    assert.equal(result.status, expected === 'PASS' ? 0 : 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, expected);
  }
});

test('舊專案無設計可略過，舊版目錄內有引用則攔截，錯誤根路徑不可略過', t => {
  const cli = fileURLToPath(new URL('../scripts/design-check.mjs', import.meta.url));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-design-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = path => spawnSync(process.execPath, [cli, path], { encoding: 'utf8' });
  assert.equal(run(path.join(root, 'missing')).status, 2);
  for (const [dir, file, content] of [['docs/bdd/page', 'legacy.feature', scenario],
    ['.bdd/old', 'MODULE.md', manifest + '設計稿 UI-07']]) {
    const base = path.join(root, dir);
    fs.mkdirSync(base, { recursive: true });
    const name = path.join(base, file);
    fs.writeFileSync(name, '');
    assert.equal(run(root).status, 0);
    assert.equal(run(name).status, 2);
    fs.writeFileSync(name, content);
    const result = run(root);
    assert.equal(result.status, 1);
    assert.ok(JSON.parse(result.stdout).issues.some(issue => issue.file === dir + '/' + file));
    fs.writeFileSync(name, '');
  }
});

test('移除情境的編號不是設計依據，正文未決仍保留原行號', async t => {
  const { checkDesign } = await sample();
  const root = fixture(t, '場景：文案');
  const name = path.join(root, '.bdd/modules/catalog/MODULE.md');
  const metadata = '\uFEFF---\r\nprefix: UI\r\npaths: src/**\r\nremoved:\r\n  - UI-03 舊版\r\n---\r\n';
  fs.writeFileSync(name, metadata);
  assert.equal(checkDesign(root).status, 'PASS');
  fs.appendFileSync(name, 'UI-04 待確認');
  assert.ok(checkDesign(root).issues.some(issue => issue.id === 'UI-04' && issue.line === 7));
});

test('兩側同時缺少控制項狀態或層級的舊量測不可通過', async t => {
  const { checkDesign, row } = await sample();
  const root = fixture(t);
  for (const change of [{ control: undefined }, { control: 1 }, { depth: undefined }, { depth: 0.5 }, { depth: -1 }]) {
    const elements = [{ ...element, ...change }];
    const results = [{ ...row, prototype: { ...row.prototype, elements }, implementation: { ...row.implementation, elements } }];
    assert.ok(checkDesign(root, { specs: [spec] }, { results }).issues.some(issue => issue.rule === 'missing-evidence'));
  }
});

/** 組合與目前規格完全相符的最小原始量測。 */
async function sample() {
  const { specFingerprint } = await import('../scripts/lib/design-diff.mjs');
  const { checkDesign } = await import('../scripts/lib/design-coverage.mjs');
  const region = { elements: [element], viewport: spec.viewport, visualHash: 'a'.repeat(64) };
  const row = { ...spec, fingerprint: specFingerprint(spec), status: 'PASS', differences: [],
    prototype: { ...region, region: 'main' }, implementation: { ...region, region: 'article' } };
  return { checkDesign, row };
}

test('逐規格攔截缺情境、缺測、版本不符、差異及虛報通過', async t => {
  const { checkDesign, row } = await sample();
  const root = fixture(t);
  const config = { specs: [spec] };
  const run = (results, repo = root) => checkDesign(repo, config, { results }).issues.map(i => i.rule);
  assert.deepEqual(run([row]), []);
  const partial = [{ ...element, style: { 'font-size': '18px' } }];
  assert.ok(run([{ ...row, prototype: { ...row.prototype, elements: partial },
    implementation: { ...row.implementation, elements: partial } }]).includes('missing-evidence'));
  assert.ok(run([row], fixture(t, scenario.replace('@樣式驗證', ''))).includes('missing-scenario'));
  const quoted = scenario.replace('# 依據 UI-01', '') + '\n"""\n# 依據 UI-01\n"""';
  assert.ok(run([row], fixture(t, quoted)).includes('missing-scenario'));
  assert.ok(run([]).includes('missing-evidence'));
  assert.ok(run([{ ...row, version: 'v0' }]).includes('stale-evidence'));
  assert.ok(run([{ ...row, differences: [{}] }]).includes('unresolved-difference'));
  assert.ok(run([{ ...row, implementation: { ...row.implementation,
    elements: [{ ...element, text: '其他' }] } }]).includes('unresolved-difference'));
  assert.ok(run([{ ...row, prototype: { ...row.prototype, viewport: {} } }]).includes('missing-evidence'));
  assert.ok(run([{ ...row, prototype: { ...row.prototype, elements: [{ ...element, excluded: true }] } }]).includes('missing-evidence'));
  assert.ok(run([{ ...row, prototype: { elements: [] } }]).includes('missing-evidence'));
  assert.ok(run([row, row]).length);
});

for (const [name, change] of [
  ['稿件', { source: 'another.html' }], ['版本', { version: 'v2' }], ['畫面', { screen: '嵌入' }],
  ['狀態', { state: '已篩選' }], ['視窗', { viewport: { width: 375, height: 720 } }],
  ['區域', { prototype: { ...spec.prototype, region: 'section' } }],
  ['就緒', { implementation: { ...spec.implementation, ready: '.done' } }],
  ['容差', { tolerance: { y: 1 } }], ['公開文字', { publicText: ['清單'] }],
  ['遮罩', { implementation: { ...spec.implementation, masks: ['.private'] } }],
  ['框架', { prototype: { ...spec.prototype, frame: 'iframe' } }],
  ['排除', { exclusions: [{ prototype: '.n', implementation: '.n', reason: '筆數', approval: '決議' }] }],
]) {
  test('規格改變須重驗：' + name, async t => {
    const { checkDesign, row } = await sample();
    const report = checkDesign(fixture(t), { specs: [{ ...spec, ...change }] }, { results: [row] });
    assert.notEqual(report.status, 'PASS');
    assert.ok(report.issues.some(issue => issue.id === spec.id && issue.rule === 'stale-evidence'));
  });
}

test('共用元件每個畫面都須有自己的情境與證據，不能複用或跨畫面核准', async t => {
  const { checkDesign, row } = await sample();
  const { specFingerprint } = await import('../scripts/lib/design-diff.mjs');
  const tab = { ...spec, id: 'UI-02', screen: '嵌入' };
  const second = { ...row, id: tab.id, screen: tab.screen, fingerprint: specFingerprint(tab) };
  const both = fixture(t, scenario + '\n' + scenario.replace('UI-01', 'UI-02').replace('AA-01', 'AA-02'));
  const run = (results, root = both) => checkDesign(root, { specs: [spec, tab] }, { results });
  assert.equal(run([row, second]).status, 'PASS');
  for (const [report, rule] of [[run([row]), 'missing-evidence'], [run([row, second], fixture(t)), 'missing-scenario'],
    [run([row, { ...row, id: tab.id }]), 'stale-evidence'], [run([row, second, second]), 'duplicate-evidence'],
    [run([row, { ...second, differences: [{ kind: '重複' }] }]), 'unresolved-difference']]) {
    assert.notEqual(report.status, 'PASS');
    assert.ok(report.issues.some(issue => issue.id === tab.id && issue.rule === rule));
  }
});

test('未決註記核准只適用同一條、同版本，不能掩蓋其他差異', async t => {
  const { checkDesign, row } = await sample();
  const note = 'UI-01 按鈕與設計稿不同，待確認';
  const root = fixture(t, scenario, note);
  const approval = { id: spec.id, version: spec.version, file: '.bdd/modules/catalog/MODULE.md', line: 5,
    note, approvedBy: '需求方代表', basis: '決議紀錄 A' };
  const check = (approvals, repo = root) => checkDesign(repo, { specs: [spec], approvals }, { results: [row] });
  assert.equal(check([]).issues[0].id, spec.id);
  assert.equal(check([approval]).status, 'PASS');
  for (const changed of [{ id: 'UI-02' }, { line: 6 }, { file: '.bdd/modules/catalog/view.feature' },
    { version: 'v2' }, { note: note + '。' }]) {
    assert.notEqual(check([{ ...approval, ...changed }]).status, 'PASS');
  }
  for (const field of ['basis', 'approvedBy', 'version', 'note']) {
    assert.notEqual(check([{ ...approval, [field]: '' }]).status, 'PASS');
  }
  const other = fixture(t, scenario + '\n# UI-01 按鈕待確認', note);
  assert.notEqual(check([approval], other).status, 'PASS');
});
