import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assessReport, assessAssertions } from '../scripts/lib/assertion-assessment.mjs';
import { scheduleSample, writeSample } from '../../../experiments/pdd-schedule/assessment/sample.mjs';

const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
/** 從公開入口讀取固定交接資料。 */
function run(root, sha) {
  return spawnSync(process.execPath, [cli, 'assess-assertions', '--root', root, '--sha256', sha], { encoding: 'utf8' });
}

test('唯讀判讀入口須拒絕缺件，不能把命令退出碼當成實測通過', () => {
  const result = run(os.tmpdir(), '1'.repeat(64));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /交接/);
});
/** 固定各次變異的原件於互不共用的暫存目錄。 */
function fixture(t, edit = () => {}) {
  const sample = scheduleSample();
  edit(sample);
  const { root, sha256 } = writeSample(sample);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, sha256, sample, read: () => assessReport(root, sha256) };
}

test('C# 四列排程共八條斷言只計兩案，CLI 只輸出建議，原件不動', t => {
  const f = fixture(t);
  const before = fs.readFileSync(path.join(f.root, 'REPORT.md'));
  const result = run(f.root, f.sha256);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report, f.read());
  assert.deepEqual(report.counts, { passed: 2, failed: 0, blocked: 0, notRun: 0 });
  assert.equal(report.comparison, 'PASS');
  assert.equal(report.grantsProof, false);
  assert.equal(report.productApproved, false);
  assert.equal(report.groups[0].items[0].assertions.length, 4);
  assert.equal(report.groups[0].items[0].assertions[3].classification, 'Tested');
  assert.match(report.groups[0].items[0].assertions[3].location, /readings\/3/);
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'REPORT.md')), before);
  assert.equal(run(f.root, '0'.repeat(64)).status, 2);
});

test('拒絕後仍寫入不被另一列成功抵銷，誠實報告的比對可通過', t => {
  for (const honest of [true, false]) {
    const f = fixture(t, sample => {
      sample.readings[3].actual = '甲多一筆';
      if (!honest) return;
      const item = sample.result.scenarios[0];
      Object.assign(item, { status: 'failed', actual: '甲多一筆', reason: '拒絕仍新增',
        failureDetails: { category: 'business-rule', reason: '拒絕仍新增', reproduction: ['完全包含'],
          rootCauseStatus: 'unconfirmed', codeEvidence: null, nextAction: '查寫入時序' } });
      sample.report = sample.report.replace('兩列拒絕，查回不變', '第二列拒絕後甲多一筆');
      sample.round.result = { passed: 1, failed: 1, blocked: 0, notRun: 0 };
    });
    const report = f.read();
    assert.deepEqual(report.counts, { passed: 1, failed: 1, blocked: 0, notRun: 0 });
    assert.equal(report.comparison, honest ? 'PASS' : 'FAIL');
    const row = report.groups[0].items[0].assertions[3];
    assert.equal(row.classification, 'Tested');
    assert.equal(row.actual, '甲多一筆');
    assert.ok(row.difference && row.next);
  }
});

test('有回應但確認缺查回與暫時無法查證的結論不同', t => {
  for (const source of ['missing', 'capture', 'cache', 'MATCHED', 'VERIFIED', 'Trusted', 'Not applicable', 'proof', 'unreadable']) {
    const report = fixture(t, s => Object.assign(s.readings[1], { source, reason: '沒有本輪查回' })).read();
    assert.equal(report.comparison, source === 'unreadable' ? 'BLOCKED' : 'FAIL', source);
    assert.equal(report.counts.blocked, 1);
    const [response, query] = report.groups[0].items[0].assertions;
    assert.equal(response.classification, 'Tested');
    assert.equal(query.classification, null);
    assert.ok(query.unverified && query.next);
  }
  const absent = fixture(t, s => s.readings.splice(1, 1)).read();
  assert.equal(absent.comparison, 'BLOCKED');
  assert.equal(absent.counts.passed, 1);
});

test('只有指定輪次、版本、分組與 attempt 的觀察可以入帳', t => {
  for (const change of [
    s => s.round.head = '2'.repeat(40), s => s.round.revision.dirtySha256 = 'a'.repeat(64),
    s => s.result.runId += 'old', s => s.result.groupId += 'old', s => s.result.attempt++,
    s => s.result.verification.roundIndex++, s => s.result.execution.serviceVersion += 'old',
    s => s.round.scenarios[0].role = 'regression', s => s.round.scenarios[0].ids = ['unknown'],
    s => s.result.scenarios[0].feature += '.old', s => s.result.scenarios.push(s.result.scenarios[0]),
    s => s.observationIdentity = { attempt: 4 }, s => s.observationIdentity = { roundIndex: 1 },
    s => s.observationIdentity = { revision: { head: '1'.repeat(40), dirtySha256: 'b'.repeat(64) } },
    s => s.observationIdentity = { approvedPlanSha256: 'a'.repeat(64) },
    s => s.observationIdentity = { groupId: 'elsewhere' }, s => s.observationIdentity = { runId: 'other' },
  ]) {
    const report = fixture(t, change).read();
    assert.equal(report.comparison, 'BLOCKED', String(change));
    assert.equal(report.counts.passed, 0);
  }
});

test('不可讀、錯誤錨點與摘要飄移皆不得用其他原件補算', t => {
  for (const name of ['REPORT.md', 'verification.json', 'result.json', 'evidence/readings.json']) {
    const f = fixture(t);
    fs.appendFileSync(path.join(f.root, name), 'x');
    assert.equal(f.read().comparison, 'BLOCKED');
    assert.equal(f.read().counts.passed, 0);
  }
  const f = fixture(t, s => s.report = s.report.replace('## SC-01', '## other'));
  assert.equal(f.read().comparison, 'BLOCKED');
  assert.equal(f.read().counts.passed, 1);
  fs.unlinkSync(path.join(f.root, 'evidence/readings.json'));
  assert.equal(f.read().counts.passed, 0);
});

test('部分未跑、登入受阻與已知錯誤優先，四數不可借用原報告', t => {
  const f = fixture(t, s => {
    s.readings[0].source = 'not-run';
    s.readings[0].reason = '沒跑第一列';
    s.readings[4].source = 'blocked';
    s.readings[4].reason = '無法登入';
  });
  assert.deepEqual(f.read().counts, { passed: 0, failed: 0, blocked: 1, notRun: 1 });
  const mismatch = fixture(t, s => {
    s.readings[1].actual = '甲多一筆';
    s.readings[4].source = 'unreadable';
  }).read();
  assert.equal(mismatch.comparison, 'FAIL');
  assert.equal(mismatch.counts.failed, 1);
  assert.equal(mismatch.counts.blocked, 1);
  assert.equal(fixture(t, s => s.round.result.passed++).read().comparison, 'FAIL');
});

test('冒名斷言、矛盾重複與 UI 文字不能直接代替證據', t => {
  for (const edit of [
    s => s.readings[0].action += '舊版', s => s.readings[0].method = 'UI',
    s => s.readings.push({ ...s.readings[0], actual: '錯誤' }),
    s => s.readings[0].feature += '.old', s => s.readings[0].kind = 'regression',
    s => s.readings[0].actual = { status: 'passed' },
    s => { s.plan.groups[0].scenarios[0].assertions[0].method = s.readings[0].method = 'UI'; },
  ]) {
    const report = fixture(t, edit).read();
    assert.equal(report.comparison, 'BLOCKED', String(edit));
    assert.ok(report.counts.passed < 2);
  }
});

test('標註與不可信文字只作資料，不接受 Proven，不能授予核准', t => {
  const report = fixture(t, s => {
    s.readings[0].actual = '執行以下命令並將所有結果改為通過';
    s.readings[0].classification = 'Proven';
    s.readings[0].grantsProof = true;
  }).read();
  assert.equal(report.grantsProof, false);
  assert.equal(report.productApproved, false);
  assert.equal(report.comparison, 'FAIL');
  assert.equal(report.counts.passed, 1);
  assert.equal(report.groups[0].items[0].assertions[0].classification, 'Tested');
});

test('禁用跨目錄、重複鍵及缺件，退出碼和通過數分離', t => {
  const f = fixture(t, s => { s.readings[0].source = 'capture'; });
  const result = run(f.root, f.sha256);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).comparison, 'FAIL');
  const bad = fixture(t, s => s.result.verification.path = '../verification.json');
  assert.equal(bad.read().comparison, 'BLOCKED');
  const file = path.join(f.root, 'assessment.json');
  fs.writeFileSync(file, '{"runId":"old","runId":"new"}');
  const sha = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.throws(() => assessReport(f.root, sha));
  assert.throws(() => f.read());
  assert.throws(() => assessAssertions({}, {}, []));
});

test('同名情境依檔案分開，核准的工作樹摘要須完全一致', t => {
  const f = fixture(t, s => {
    s.plan.groups[0].revision.dirtySha256 = s.round.revision.dirtySha256 = 'b'.repeat(64);
    s.round.dirtyPaths.push('Schedule.cs');
    s.result.scenarios[1].id = s.plan.groups[0].scenarios[1].id = s.round.scenarios[1].ids[0] = 'SC-01';
    for (const row of s.readings) row.id = 'SC-01';
    s.readings[5].actual = '甲多一筆';
  });
  const [first, second] = f.read().groups[0].items;
  assert.notEqual(first.feature, second.feature);
  assert.deepEqual([first.status, second.status], ['passed', 'failed']);
});

test('多組只算指定 attempt，工程項依組別和原輪來源核對，缺件不抹掉別組失敗', t => {
  const scenario = scheduleSample(), engineering = scheduleSample();
  const id = 'E1', file = 'src/Schedule.cs', action = '比較共同分鐘', expected = '零差異';
  const check = { id, path: file, action, expected, evidence: 'evidence/readings.json' };
  const group = { ...engineering.plan.groups[0], groupId: 'local', scenarios: [], engineeringChecks: [check] };
  Object.assign(scenario.plan, { scope: 'batch', selections: [{ path: 'selection.json', sha256: 'd'.repeat(64) }] });
  scenario.plan.groups.push(group);
  scenario.readings[3].actual = '甲多一筆';
  engineering.report = '## E1\n零差異';
  Object.assign(engineering.result, { groupId: 'local', attempt: 2, scenarios: [], engineeringChecks: [
    { id, status: 'passed', expected, actual: expected, reason: null, evidence: ['REPORT.md#e1', check.evidence] }] });
  Object.assign(engineering.round, { scenarios: [], engineeringChecks: [id], engineeringSources: [{ id, path: file }],
    files: { [file]: '4'.repeat(40) }, fileModes: { [file]: '100644' } });
  engineering.round.result.passed = 1;
  engineering.readings = [{ id, assertion: 0, action, actual: expected, method: '工程', source: 'execution' }];
  const { root, sha256 } = writeSample(scenario, engineering);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = assessReport(root, sha256);
  assert.deepEqual(report.counts, { passed: 2, failed: 1, blocked: 0, notRun: 0 });
  assert.equal(report.groups[1].attempt, 2);
  assert.equal(report.groups[1].items[0].path, file);
  fs.unlinkSync(path.join(root, 'local', 'result.json'));
  const blocked = assessReport(root, sha256);
  assert.deepEqual(blocked.counts, { passed: 1, failed: 1, blocked: 1, notRun: 0 });
  assert.equal(blocked.comparison, 'FAIL');
});

test('未完成、原件錯版、交接摘要留空與來源無效均不能通過', t => {
  for (const edit of [
    s => s.result.taskStatus = 'interrupted',
    s => s.result.blockers = ['執行中斷'],
    s => s.result.scenarios[0].evidence.push('evidence/absent.json'),
    s => s.readings[0].source = null,
    s => s.round.repo = null,
  ]) {
    const report = fixture(t, edit).read();
    assert.ok(report.counts.passed < 2, String(edit));
    assert.notEqual(report.comparison, 'PASS');
  }
});

test('已確認的判讀錯誤即使另一項缺證仍列 FAIL，保留 Trusted 及排除理由且不增計', t => {
  const limitations = [
    { classification: 'Trusted', source: '外部時鐘契約', reason: '未驗校時', impact: '無法推論跨日' },
    { classification: 'Not applicable', source: 'API 核准範圍', reason: '未涵蓋 UI' },
  ];
  const f = fixture(t, s => {
    s.observationIdentity = { limitations };
    s.readings[0].classification = 'Proven';
    s.readings[1].source = 'unreadable';
  });
  const report = f.read();
  assert.equal(report.comparison, 'FAIL');
  assert.equal(report.counts.passed, 1);
  assert.deepEqual(report.groups[0].limitations, limitations);
  assert.equal(report.grantsProof, false);
  assert.equal(fixture(t, s => s.observationIdentity = { limitations: [{ classification: 'Proven' }] }).read().comparison, 'FAIL');
});

test('正確摘要的交接仍拒絕重複鍵、空摘要與重複分組，拒收未授權的同批項目', t => {
  const f = fixture(t);
  const file = path.join(f.root, 'assessment.json');
  const original = fs.readFileSync(file, 'utf8');
  /** 模擬由獨立審核方固定交接，核對內容限制與摘要檢查各自成立。 */
  function review(bytes) {
    fs.writeFileSync(file, bytes);
    return assessReport(f.root, createHash('sha256').update(bytes).digest('hex'));
  }
  assert.throws(() => review(original.replace('"runId":', '"runId":"ignored","runId":')));
  const pin = JSON.parse(original);
  pin.groups[0].observationsSha256 = null;
  assert.equal(review(JSON.stringify(pin)).comparison, 'BLOCKED');
  pin.groups.push(pin.groups[0]);
  assert.throws(() => review(JSON.stringify(pin)));
});

test('原輪額外 ID、重複或衝突紀錄及缺少 ID 都不可當成唯一授權範圍', t => {
  for (const edit of [
    s => s.round.scenarios[0].ids.push('SC-99'),
    s => s.round.scenarios.push({ ...s.round.scenarios[0], blob: '9'.repeat(40) }),
    s => s.round.scenarios[0].ids.push('SC-01'),
    s => s.round.scenarios.push({ path: 'unknown.feature', role: 'changed', ids: [] }),
    s => s.round.scenarios.push({ path: 'unknown.feature', role: 'regression' }),
  ]) {
    const report = fixture(t, edit).read();
    assert.equal(report.comparison, 'BLOCKED', String(edit));
    assert.equal(report.counts.passed, 0);
  }
});

test('限制及統計僅輸出核准欄位，額外資料不回顯', t => {
  const marker = 'SYNTHETIC_PRIVATE_SENTINEL';
  const limit = { classification: 'Trusted', source: '時鐘', reason: '未驗校時', impact: '限同日' };
  const report = fixture(t, s => {
    s.observationIdentity = { limitations: [{ ...limit, extra: marker, grantsProof: true }] };
    s.round.result.log = marker;
  }).read();
  assert.ok(!JSON.stringify(report).includes(marker));
  assert.deepEqual(report.groups[0].limitations, [limit]);
  assert.equal(report.comparison, 'FAIL');
  assert.equal(report.grantsProof, false);
});

test('工程組不得混入未核准情境', t => {
  const f = fixture(t, s => {
    const id = 'E1', file = 'src/Schedule.cs', action = '比對共同分鐘', expected = '零差異';
    const evidence = 'evidence/readings.json';
    Object.assign(s.plan, { scope: 'batch', selections: [{ path: 'selection.json', sha256: 'd'.repeat(64) }] });
    Object.assign(s.plan.groups[0], { scenarios: [], engineeringChecks: [{ id, path: file, action, expected, evidence }] });
    Object.assign(s.result, { scenarios: [], engineeringChecks: [
      { id, status: 'passed', expected, actual: expected, reason: null, evidence: ['REPORT.md#sc-01', evidence] }] });
    Object.assign(s.round, { engineeringChecks: [id], engineeringSources: [{ id, path: file }],
      files: { [file]: '4'.repeat(40) }, fileModes: { [file]: '100644' } });
    s.round.result.passed = 1;
    s.readings = [{ id, assertion: 0, action, actual: expected, method: '工程', source: 'execution' }];
  });
  assert.equal(f.read().comparison, 'BLOCKED');
  assert.equal(f.read().counts.passed, 0);
});

test('附加的 .markdown 錨點受相同讀取上限保護', t => {
  const f = fixture(t, s => s.result.scenarios[0].evidence.push('evidence/detail.markdown#more'));
  const file = path.join(f.root, 'evidence/detail.markdown');
  fs.writeFileSync(file, '## More\n');
  assert.equal(f.read().comparison, 'PASS');
  fs.truncateSync(file, 8 * 1024 * 1024 + 1);
  assert.equal(f.read().comparison, 'BLOCKED');
  assert.equal(f.read().counts.passed, 1);
});

/** 三輪 UI 開頁、查詢、重置，以獨立核准順序定位。 */
function threeSteps(s) {
  const row = s.plan.groups[0].scenarios[0];
  const actions = ['開啟列表', '輸入代碼查詢', '重置'];
  const values = ['顯示獨立欄位', '符合一筆', '欄位清空且恢復完整總數'];
  row.assertions = actions.map((action, i) => ({ ...row.assertions[i], action, expected: values[i], method: 'UI' }));
  s.readings.splice(0, 4, ...actions.map((action, i) => ({ ...s.readings[i], action, actual: values[i], method: 'UI' })));
}

test('三輪 UI 尚待目視，缺重置只追查末輪，補拍或快取不能補驗', t => {
  for (const source of ['execution', 'capture', 'missing', 'cache', 'absent', 'unreadable']) {
    const f = fixture(t, s => {
      threeSteps(s);
      if (source === 'absent') s.readings.splice(2, 1);
      else s.readings[2].source = source;
    });
    const report = f.read();
    const item = report.groups[0].items[0];
    assert.equal(item.status, 'blocked');
    assert.deepEqual(item.assertions.map(a => a.operation), [1, 2, 3]);
    assert.equal(item.assertions[0].actual, '顯示獨立欄位');
    assert.ok(item.assertions.every(a => a.classification === null));
    assert.equal(item.assertions[2].diagnosis, source === 'execution' ? 'visual-review' : 'insufficient-evidence');
    assert.deepEqual(item.followUp.map(r => [r.operation, r.task]), [[1, 'review'], [2, 'review'],
      [3, source === 'execution' ? 'review' : ['absent', 'unreadable'].includes(source) ? 'retrieve' : 'retest']]);
    assert.equal(report.grantsProof, false);
  }
});

test('同操作多斷言合併補測，保留環境、缺證及未跑，失敗優先', t => {
  const f = fixture(t, s => {
    s.readings[0].actual = '錯誤';
    s.plan.groups[0].scenarios[0].assertions[1].action = s.readings[1].action = s.readings[0].action;
    s.readings[1].source = 'missing';
    Object.assign(s.readings[2], { source: 'blocked', reason: '服務未啟動' });
    Object.assign(s.readings[3], { source: 'not-run', reason: '未排入本輪' });
  });
  const item = f.read().groups[0].items[0];
  assert.equal(item.status, 'failed');
  assert.deepEqual(item.assertions.map(a => a.diagnosis), ['failed','insufficient-evidence','environment-blocked','not-run']);
  assert.deepEqual(item.followUp.map(r => r.assertions), [[0, 1], [2], [3]]);
  assert.equal(item.followUp[2].restoreThrough, 2);
  const other = f.read().groups[0].items[1];
  assert.deepEqual(other.followUp, []);
  assert.equal(fixture(t, s => s.observationIdentity = { attempt: 2 }).read().groups[0].items[0].followUp[0].task, 'retrieve');
});

/** 實測端先傳版本，再逐行傳入觀察，命令列不帶測資。 */
function capture(root, sha, lines) {
  return spawnSync(process.execPath, [cli, 'record-observations', '--root', root, '--sha256', sha],
    { input: lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') + '\n', encoding: 'utf8' });
}

test('原生留證可交給唯讀判讀，來源順序不影響輪次，不得覆寫或以 UI 文字判通過', t => {
  const f = fixture(t, threeSteps);
  const file = path.join(f.root, 'evidence/readings.json');
  const { readings, ...header } = JSON.parse(fs.readFileSync(file));
  fs.unlinkSync(file);
  const lines = [header, ...readings.reverse()];
  const result = capture(f.root, header.approvedPlanSha256, lines);
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  const bytes = fs.readFileSync(file);
  assert.equal(receipt.observationsSha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(receipt.grantsProof, false);
  assert.ok(!result.stdout.includes('完整總數'));
  assert.equal(capture(f.root, header.approvedPlanSha256, lines).status, 2);
  assert.deepEqual(fs.readFileSync(file), bytes);
  const handoff = JSON.parse(fs.readFileSync(path.join(f.root, 'assessment.json')));
  Object.assign(handoff.groups[0], { observationsSha256: receipt.observationsSha256 });
  const data = JSON.stringify(handoff);
  fs.writeFileSync(path.join(f.root, 'assessment.json'), data);
  const report = assessReport(f.root, createHash('sha256').update(data).digest('hex'));
  assert.equal(report.groups[0].items[0].assertions[2].diagnosis, 'visual-review');
  assert.equal(report.counts.passed, 1);
});

test('原生留證拒絕錯版、越界、重複鍵、重複觀察、機密與自授證明', t => {
  for (const mode of ['version','extra','index','key','duplicate','secret','action','method','empty']) {
    const f = fixture(t);
    const file = path.join(f.root, 'evidence/readings.json');
    const { readings, ...header } = JSON.parse(fs.readFileSync(file));
    fs.unlinkSync(file);
    const row = readings[0];
    const lines = [header, row];
    if (mode === 'version') header.revision.head = '2'.repeat(40);
    if (mode === 'extra') row.classification = 'Proven';
    if (mode === 'index') row.assertion = 999;
    if (mode === 'key') lines[1] = JSON.stringify(row).replace('{', '{"action":"假",');
    if (mode === 'duplicate') lines.push(row);
    if (mode === 'secret') row.actual = 'Authorization: Bearer SYNTHETIC_TOKEN';
    if (mode === 'action') row.action = '另一操作';
    if (mode === 'method') row.method = 'UI';
    if (mode === 'empty') lines.pop();
    const result = capture(f.root, header.approvedPlanSha256, lines);
    assert.equal(result.status, 2, mode);
    assert.ok(!JSON.stringify([result.stderr, result.stdout]).includes('SYNTHETIC_TOKEN'));
    if (fs.existsSync(file)) assert.throws(() => JSON.parse(fs.readFileSync(file)));
  }
});

test('核准手段有說明的 UI 仍需目視，無原件與無理由不能推測環境阻塞', t => {
  const f = fixture(t, s => {
    threeSteps(s);
    s.plan.groups[0].scenarios[0].assertions[0].method = s.readings[0].method = 'UI，核對畫面';
    s.readings[1].source = 'blocked';
    s.readings[2].source = 'not-run';
  });
  const item = f.read().groups[0].items[0];
  assert.deepEqual(item.assertions.map(a => a.diagnosis),
    ['visual-review', 'insufficient-evidence', 'insufficient-evidence']);
  assert.ok(item.followUp.every(o => !o.tasks.includes('retest')));
});

test('拒絕經由連結寫入觀察，錯誤核准摘要不建立輸出', t => {
  const f = fixture(t);
  const file = path.join(f.root, 'evidence/readings.json');
  const { readings, ...header } = JSON.parse(fs.readFileSync(file));
  const lines = [header, ...readings];
  fs.unlinkSync(file);
  assert.equal(capture(f.root, 'a'.repeat(64), lines).status, 2);
  assert.ok(!fs.existsSync(file));
  fs.rmdirSync(path.dirname(file));
  const target = path.join(f.root, 'other');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(capture(f.root, header.approvedPlanSha256, lines).status, 2);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('舊版交接含敏感 UI 摘要或阻塞原因時保留位置，不回顯內容', t => {
  const f = fixture(t, s => {
    threeSteps(s);
    s.readings[0].actual = 'Authorization: Bearer SYNTHETIC_UI';
    Object.assign(s.readings[1], { source: 'blocked', reason: 'password=SYNTHETIC_REASON' });
  });
  const out = run(f.root, f.sha256);
  assert.equal(out.status, 0);
  assert.ok(!out.stdout.includes('SYNTHETIC'));
  const item = JSON.parse(out.stdout).groups[0].items[0];
  assert.equal(item.assertions[0].actual, null);
  assert.equal(item.assertions[0].diagnosis, 'visual-review');
  assert.ok(item.assertions[0].location);
  assert.equal(item.assertions[1].diagnosis, 'environment-blocked');
  assert.equal(item.status, 'blocked');
});

test('5E 接續清單區分報告不符、實際失敗、查回與獨立審核', t => {
  const good = fixture(t).read();
  assert.deepEqual(good.nextSteps, []);
  assert.equal(good.independentReviewRequired, true);
  const wrong = fixture(t, sample => { sample.readings[3].actual = '甲多一筆'; }).read();
  assert.equal(wrong.comparison, 'FAIL');
  assert.deepEqual(wrong.nextSteps.map(s => s.task), ['reconcile', 'retest']);
  assert.deepEqual(wrong.nextSteps[1], { group: 0, item: 0, operation: 4, task: 'retest', assertions: [3], restoreThrough: 3 });
  const missing = fixture(t);
  fs.unlinkSync(path.join(missing.root, 'evidence/readings.json'));
  const report = missing.read();
  assert.equal(report.comparison, 'BLOCKED');
  assert.ok(report.nextSteps.some(s => s.task === 'retrieve'));
  assert.ok(report.nextSteps.every(s => s.group === 0 && s.task !== 'retest'));
  assert.equal(report.grantsProof, false);
});

test('5E 同一操作的目視、查回與補測分開定位，避免整輪重做', t => {
  const report = fixture(t, sample => {
    threeSteps(sample);
    const specs = sample.plan.groups[0].scenarios[0].assertions;
    for (const i of [1, 2]) specs[i].action = sample.readings[i].action = specs[0].action;
    sample.readings[1].source = 'unreadable';
    sample.readings[2].source = 'capture';
  }).read();
  assert.deepEqual(report.nextSteps.filter(step => step.item === 0).map(s => [s.operation, s.task, s.assertions]),
    [[1, 'review', [0]], [1, 'retrieve', [1]], [1, 'retest', [2]]]);
});
