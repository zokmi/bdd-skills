import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { explainRun, explainCommand } from '../scripts/lib/run-explain.mjs';

/** 在同一時鐘上建立毫秒級測試時刻。 */
const at = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

/** 建立互相隔離的本機計時原件及實際查詢入口。 */
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  /** 寫入本次測試用的普通 JSON 檔。 */
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  /** 透過和命令列相同的函式執行批次查詢。 */
  const run = context => explainRun(dir, 'R1', context);
  return { dir, write, run };
}

test('單獨查詢 profile，跨階段重疊只計一次，缺原件與未量測分列', t => {
  const { dir, write, run } = fixture(t);
  write('profile.json', { version: 1, runId: 'R1', startedAt: at(0), endedAt: at(100),
    counts: { cliCalls: 4, fixtureRequests: 5, fixtureReused: 3 }, spans: [
      { id: 'a', phase: 'build', startedAt: at(10), endedAt: at(60) },
      { id: 'b', phase: 'apiAction', startedAt: at(40), endedAt: at(80) },
      { id: 'c', phase: 'retry', startedAt: at(60), endedAt: at(80) },
    ] });
  const before = fs.readFileSync(path.join(dir, 'profile.json'));
  const data = run();
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.runId, 'R1');
  assert.equal(data.status, 'partial');
  assert.equal(data.approvedPlanSha256, null);
  assert.equal(data.profile.coveredMs, 70);
  assert.equal(data.profile.unmeasuredMs, 30);
  assert.equal(data.profile.unmeasuredRate, 0.3);
  assert.deepEqual(data.profile.unmeasuredIntervals, [
    { startedAt: at(0), endedAt: at(10) }, { startedAt: at(80), endedAt: at(100) },
  ]);
  assert.equal(data.profile.counts.cliCalls, 4);
  assert.equal(data.profile.fixtureReuseRate, 0.6);
  assert.equal(data.profile.retryCount, 1);
  assert.equal(data.profile.retryMs, 20);
  assert.equal(data.profile.humanWaitMs, null);
  assert.equal(data.intervals.firstToLastMs, null);
  assert.equal(data.intervals.lastToDeliveryMs, null);
  assert.equal(data.timing, null);
  assert.equal(data.handoff, null);
  assert.deepEqual(data.missingSources, ['timing', 'handoff', 'milestones']);
  assert.deepEqual(fs.readdirSync(dir), ['profile.json']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'profile.json')), before);
});

/** 固定同輪、同計畫且已有一組開始的登記簿快照。 */
function snapshot(dir) {
  const root = fs.realpathSync.native(dir);
  const planHash = 'a'.repeat(64);
  const assignmentHash = 'b'.repeat(64);
  const claim = { root, runId: 'R1', groupId: 'query', attempt: 1, assignmentHash, planHash,
    phase: 'start', scenarioId: 'OR-01', approvedAt: at(10), readyAt: at(25), startedAt: at(30),
    firstAt: at(40), lastPrerequisite: 'product-P', claimId: 'sensitive' };
  const assignment = { scenarios: [{ id: 'OR-01' }], apiUrl: 'sensitive' };
  return { root, report: { runId: 'R1', approvedPlanSha256: planHash, groups: [
    { groupId: 'query', attempt: 1, status: 'running', assignmentSha256: assignmentHash },
    { groupId: 'create', attempt: 1, status: 'waiting', reason: 'dependency', owner: 'query', source: 'sensitive' },
  ] }, registry: { claims: new Map([['current', claim]]) }, snapshot: { approvedAt: at(10), observed: Date.parse(at(30)) },
    entries: new Map([['query', { assignment }], ['create', { assignment: { scenarios: [{ id: 'OR-02' }], dependsOn: ['query'] } }]]) };
}

/** 寫入批次交接原件，時刻對應登記簿，保留工具失敗資料。 */
function dispatch(dir, write, runId = 'R1') {
  const key = JSON.stringify([runId, 'query', 1]);
  const worker = 'handoff-' + createHash('sha256').update(key).digest('hex');
  fs.mkdirSync(path.join(dir, worker));
  write(path.join(worker, 'dispatch.json'), { version: 1, runId, groupId: 'query', attempt: 1,
    at: at(20), briefSha256: 'd'.repeat(64) });
  write(path.join(worker, 'sent.json'), { at: at(22) });
  write(path.join(worker, 'received.json'), { receivedAt: at(23), readAt: at(24) });
  write(path.join(worker, 'event-1.json'), { kind: 'registry', readyAt: at(25), claimedAt: at(27),
    startedAt: at(30), firstAt: at(40) });
  write(path.join(worker, 'event-2.json'), { kind: 'login', from: at(31), to: at(36), failed: true });
  return worker;
}

test('串接核准、首案、末案和交付，交接與就緒等待分列，人工等待取聯集', t => {
  const { dir, write, run } = fixture(t);
  write('profile.json', { version: 1, runId: 'R1', startedAt: at(0), endedAt: at(100), spans: [] });
  write('milestones.json', { version: 1, runId: 'R1', lastCaseAt: at(90), humanWaits: [
    { startedAt: at(7), endedAt: at(12) }, { startedAt: at(4), endedAt: at(9) },
  ] });
  const worker = dispatch(dir, write);
  const data = run(snapshot(dir));
  assert.equal(data.approvedPlanSha256, 'a'.repeat(64));
  assert.deepEqual(data.intervals, { selectionToApprovalMs: 10, approvalToFirstMs: 30, firstToLastMs: 50, lastToDeliveryMs: 10 });
  assert.deepEqual(data.missingSources, []);
  assert.equal(data.profile.humanWaitMs, 8);
  assert.equal(data.profile.retryCount, null);
  assert.equal(data.timing.firstMs, 30);
  assert.equal(data.timing.longest.waitMs, 15);
  assert.equal(data.timing.attempts[0].lastPrerequisite, 'product-P');
  assert.equal(data.timing.attempts[1].state, 'pending');
  assert.equal(data.blockers[0].reason, 'dependency');
  assert.equal(data.blockers[0].dependsOn, 'query');
  assert.equal(data.handoff.groups[0].sendToReceiveMs, 1);
  assert.equal(data.handoff.groups[0].dispatchToFirstMs, 20);
  assert.equal(data.handoff.groups[0].steps.login.failed, 1);
  assert.equal(data.handoff.groups[0].source, worker);
  assert.deepEqual(data.sources.handoff, [worker]);
  assert.doesNotMatch(JSON.stringify(data), /sensitive|apiUrl|claimId|workerDir/);
});

test('只有登記簿仍可看已量到的首案，缺更早操作或須重審時禁止推算', t => {
  const { dir, run } = fixture(t);
  const context = snapshot(dir);
  assert.equal(run(context).intervals.approvalToFirstMs, 30);
  const claim = context.registry.claims.get('current');
  context.registry.claims.set('other', { ...claim, groupId: 'create', assignmentHash: undefined,
    firstAt: undefined, lastPrerequisite: 'https://sensitive/' });
  const data = run(context);
  assert.equal(data.intervals.approvalToFirstMs, null);
  assert.equal(data.timing.firstGap, 'operation-missing');
  assert.equal(data.profile, null);
  assert.doesNotMatch(JSON.stringify(data), /sensitive/);
  context.report.issue = 'plan-changed';
  assert.equal(run(context).status, 'review-required');
  assert.equal(run(context).next, 'review-plan');
});

test('只有交接紀錄不代替正式登記，缺原件時不補零', t => {
  const { dir, run, write } = fixture(t);
  dispatch(dir, write);
  const data = run();
  assert.equal(data.handoff.groups[0].workerToFirstMs, 9);
  assert.equal(data.intervals.approvalToFirstMs, null);
  assert.deepEqual(data.missingSources, ['profile', 'timing', 'milestones']);
});

test('明確記錄的零等待與零長整輪可區分，未知比例不填零', t => {
  const { write, run } = fixture(t);
  write('profile.json', { version: 1, runId: 'R1', startedAt: at(0), endedAt: at(0), spans: [] });
  write('milestones.json', { version: 1, runId: 'R1', humanWaits: [] });
  const data = run();
  assert.equal(data.profile.humanWaitMs, 0);
  assert.equal(data.profile.unmeasuredRate, null);
  assert.ok(data.missingIntervals.includes('lastToDeliveryMs'));
});

test('拒絕跨輪、跨目錄、非普通檔案、無任何原件和重複參數', t => {
  const { dir, write, run } = fixture(t);
  assert.throws(() => run());
  const context = snapshot(dir);
  assert.throws(() => run({ ...context, root: os.tmpdir() }), /派工目錄或輪次/);
  assert.throws(() => run({ ...context, report: { ...context.report, runId: 'other' } }), /派工目錄或輪次/);
  const args = ['--dir', dir, '--run-id', 'R1'];
  assert.throws(() => explainCommand([...args, '--dir', dir]), /重複/);
  assert.throws(() => explainCommand([...args, '--apply']));
  assert.throws(() => explainCommand(['--dir', dir]), /--run-id/);
  dispatch(dir, write, 'other');
  assert.throws(() => run(context), /交接輪次/);
  fs.mkdirSync(path.join(dir, 'profile.json'));
  assert.throws(() => run(context), /耗時紀錄檔/);
});

test('拒絕不相容的里程碑或錯輪 profile，不帶出輸入內容', t => {
  const { dir, write, run } = fixture(t);
  const profile = { version: 1, runId: 'R1', startedAt: at(0), endedAt: at(100), spans: [] };
  write('profile.json', { ...profile, runId: 'other' });
  assert.throws(() => run());
  write('profile.json', profile);
  for (const change of [{ version: 2 }, { runId: 'other' }, { token: 'sensitive' },
    { lastCaseAt: at(101) }, { lastCaseAt: 'sensitive' }, { humanWaits: [{}] },
    { humanWaits: [{ startedAt: at(21), endedAt: at(20) }] }]) {
    write('milestones.json', { version: 1, runId: 'R1', ...change });
    assert.throws(() => run(), error => !error.message.includes('sensitive'));
  }
  write('milestones.json', { version: 1, runId: 'R1', lastCaseAt: at(35) });
  const data = run(snapshot(dir));
  assert.equal(data.intervals.firstToLastMs, null);
  assert.equal(data.intervals.lastToDeliveryMs, null);
  assert.ok(data.reasons.includes('clock-conflict'));
});

test('較晚出現的其他組首操作也不能晚於末案，衝突時保留可靠的首案時間', t => {
  const { dir, write, run } = fixture(t);
  write('profile.json', { version: 1, runId: 'R1', startedAt: at(0), endedAt: at(100), spans: [] });
  write('milestones.json', { version: 1, runId: 'R1', lastCaseAt: at(65) });
  const context = snapshot(dir);
  context.registry.claims.set('second', { ...context.registry.claims.get('current'),
    groupId: 'create', assignmentHash: undefined, firstAt: at(70) });
  const data = run(context);
  assert.equal(data.intervals.approvalToFirstMs, 30);
  assert.equal(data.intervals.firstToLastMs, null);
  assert.equal(data.intervals.lastToDeliveryMs, null);
  assert.ok(data.reasons.includes('clock-conflict'));
});
