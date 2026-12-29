import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { explainRun } from '../scripts/lib/run-explain.mjs';
import { sessionProfile } from '../scripts/lib/session-profile.mjs';

/** 固定起訖方便核對各段耗時與未覆蓋的時段。 */
const at = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

/** 以私有暫存目錄驗證原件發布及實際分析結果。 */
function setup(t, cliCalls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-prof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const session = { dir, runId: 'R1' };
  return { dir, ...sessionProfile(session, cliCalls), explain: () => explainRun(dir, session.runId) };
}

test('只量收件到完成，套用以各階段為準，保留封包間與執行器外的空窗', t => {
  const { dir, add, save, explain } = setup(t);
  add({ action: 'init' }, {}, at(10), at(11));
  add({ action: 'prepare' }, {}, at(11), at(15));
  add({ action: 'dispatch', group: 'private' }, {}, at(17), at(20));
  add({ action: 'execute' }, { status: 'preview', token: 'private' }, at(20), at(22));
  add({ action: 'execute', apply: 'private' }, { status: 'passed', results: [
    { kind: 'env', status: 'passed', startedAt: at(25), endedAt: at(27) },
    { kind: 'fixture', status: 'passed', startedAt: at(27), endedAt: at(31),
      counts: { fixtureRequests: 3, fixtureReused: 2 } },
    { kind: 'api', status: 'passed', startedAt: at(31), endedAt: at(36) },
    { kind: 'ui', status: 'passed', startedAt: at(36), endedAt: at(49),
      timings: { loginMs: 0 }, items: [{ id: 'private' }] },
  ] }, at(23), at(50));
  add({ action: 'record', checks: [{ id: 'private' }] }, {}, at(50), at(53));
  add({ action: 'finish' }, {}, at(53), at(55));
  assert.equal(save().spanCount, 10);
  const { lastCaseAt, profile, intervals } = explain();
  assert.equal(profile.startedAt, at(10));
  assert.equal(profile.endedAt, at(55));
  assert.equal(profile.wallClockMs, 45);
  assert.equal(profile.overlapMs, 0);
  assert.equal(profile.unmeasuredMs, 6);
  assert.equal(profile.planningMs, 6);
  assert.equal(profile.serviceReadyMs, 6);
  assert.equal(profile.fixtureMs, 4);
  assert.equal(profile.fixtureReuseRate, 2 / 3);
  assert.equal(profile.apiActionMs, 5);
  assert.equal(profile.uiActionMs, 13);
  assert.equal(profile.evidenceMs, 3);
  assert.equal(profile.reportMs, 2);
  assert.equal(profile.counts.cliCalls, 1);
  assert.equal(profile.counts.logins, 1);
  assert.equal(profile.humanWaitMs, null);
  assert.equal(lastCaseAt, at(49));
  assert.equal(intervals.lastToDeliveryMs, 6);
  for (const name of ['profile.json', 'milestones.json']) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, name), 'utf8'), /private/);
  }
});

test('同一程序接續輪不多算呼叫，重複調度的各封包皆可辨識，無執行回執不猜末案', t => {
  const { add, save, explain } = setup(t, 0);
  add({ action: 'init' }, {}, at(0), at(1));
  add({ action: 'schedule' }, {}, at(1), at(2));
  add({ action: 'schedule', apply: 'private' }, {}, at(2), at(3));
  add({ action: 'start' }, {}, at(3), at(4));
  add({ action: 'finish' }, {}, at(4), at(4));
  save();
  const { profile, lastCaseAt, sources } = explain();
  assert.equal(profile.planningMs, 4);
  assert.equal(profile.reportMs, 0);
  assert.equal(profile.counts.cliCalls, 0);
  assert.equal(profile.counts.logins, null);
  assert.equal(lastCaseAt, null);
  assert.equal(sources.milestones, null);
});

test('失敗仍量耗時，略過未執行階段，不把開啟瀏覽器或未通過的登入當作成功', t => {
  const { add, save, explain } = setup(t);
  add({ action: 'init' }, {}, at(0), at(1));
  add({ action: 'execute', apply: 'private' }, { status: 'blocked', results: [
    { kind: 'ui', status: 'blocked', startedAt: at(1), endedAt: at(4), timings: { loginMs: 1 } },
    { kind: 'api', status: 'not-run', elapsedMs: null },
  ] }, at(1), at(5));
  add({ action: 'finish' }, {}, at(5), at(6));
  save();
  const { profile, lastCaseAt } = explain();
  assert.equal(profile.uiActionMs, 3);
  assert.equal(profile.apiActionMs, null);
  assert.equal(profile.counts.logins, null);
  assert.equal(lastCaseAt, null);
});

test('匿名 UI 不推算登入，既有里程碑及計時原件不能被覆蓋', t => {
  const { dir, add, save, explain } = setup(t);
  const prior = JSON.stringify({ version: 1, runId: 'R1', humanWaits: [] });
  const milestones = path.join(dir, 'milestones.json');
  fs.writeFileSync(milestones, prior);
  add({ action: 'init' }, {}, at(0), at(1));
  add({ action: 'execute', apply: 'private' }, { status: 'passed', results: [
    { kind: 'ui', status: 'passed', startedAt: at(2), endedAt: at(4) },
  ] }, at(1), at(5));
  add({ action: 'finish' }, {}, at(5), at(6));
  save();
  assert.equal(explain().profile.counts.logins, null);
  assert.equal(fs.readFileSync(milestones, 'utf8'), prior);
  assert.throws(() => save(), { code: 'EEXIST' });
});

test('越界時刻不得發布原件', t => {
  const { dir, add, save } = setup(t);
  add({ action: 'init' }, {}, at(0), at(1));
  add({ action: 'execute', apply: 'private' }, { status: 'passed', results: [
    { kind: 'api', status: 'passed', startedAt: at(1), endedAt: at(10) },
  ] }, at(1), at(4));
  add({ action: 'finish' }, {}, at(4), at(5));
  assert.throws(() => save());
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('已有整輪計時檔不得補入其他來源的里程碑', t => {
  const { dir, add, save } = setup(t);
  const file = path.join(dir, 'profile.json');
  fs.writeFileSync(file, 'prior');
  add({ action: 'init' }, {}, at(0), at(1));
  add({ action: 'execute', apply: 'private' }, { status: 'passed', results: [
    { kind: 'api', status: 'passed', startedAt: at(1), endedAt: at(2) },
  ] }, at(1), at(2));
  add({ action: 'finish' }, {}, at(2), at(3));
  assert.throws(() => save(), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'prior');
  assert.deepEqual(fs.readdirSync(dir), ['profile.json']);
});
