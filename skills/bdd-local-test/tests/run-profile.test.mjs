import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeProfile, createProfile } from '../scripts/lib/run-profile.mjs';

const start = '2026-01-01T00:00:00Z';
/** 建立精確至毫秒的同輪測試時刻。 */
const at = ms => new Date(Date.parse(start) + ms).toISOString();
/** 建立含同階段重疊和跨階段重疊的樣本。 */
function sample() {
  return { version: 1, runId: 'R1', startedAt: start, endedAt: at(100), counts: {
    cliCalls: 3, agentDispatches: 2, logins: 0, screenshots: 1, fixtureRequests: 4, fixtureReused: 3,
  }, spans: [
    { id: 'A', phase: 'build', startedAt: at(10), endedAt: at(60) },
    { id: 'B', phase: 'build', startedAt: at(20), endedAt: at(30) },
    { id: 'C', phase: 'uiAction', startedAt: at(40), endedAt: at(80) },
    { id: 'D', phase: 'retry', startedAt: at(60), endedAt: at(80) },
  ] };
}

test('整輪及階段各自去重，重試交疊不重算', () => {
  const p = analyzeProfile(sample(), 'R1');
  assert.equal(p.wallClockMs, 100);
  assert.equal(p.coveredMs, 70);
  assert.equal(p.overlapMs, 50);
  assert.equal(p.unmeasuredMs, 30);
  assert.equal(p.buildMs, 50);
  assert.equal(p.uiActionMs, 40);
  assert.equal(p.retryMs, 20);
  assert.equal(p.reportMs, null);
  assert.equal(p.fixtureReuseRate, 0.75);
  assert.equal(p.counts.logins, 0);
  assert.equal(p.longest[0].id, 'A');
});

test('無樣本與零耗時分開，支援有時區的時刻', () => {
  const data = { ...sample(), counts: {}, spans: [] };
  assert.equal(analyzeProfile(data, 'R1').unmeasuredMs, 100);
  data.spans.push({ id: 'Z', phase: 'dbAction', startedAt: '2026-01-01T08:00:00+08:00', endedAt: start });
  const p = analyzeProfile(data, 'R1');
  assert.equal(p.dbActionMs, 0);
  assert.equal(p.counts.logins, null);
  assert.equal(p.fixtureReuseRate, null);
});

test('拒絕混輪、重複、越界、時間倒置及不合理計數', () => {
  for (const change of [
    d => d.runId = 'X', d => d.version++, d => d.endedAt = at(-1),
    d => d.spans.push(d.spans[0]), d => d.spans[0].phase = 'unknown',
    d => d.spans[0].startedAt = at(-1), d => d.spans[0].endedAt = at(101),
    d => d.spans[0].endedAt = start, d => d.spans[0].startedAt = '2026-02-30T00:00:00Z',
    d => delete d.spans[0].endedAt, d => d.counts.fixtureReused = 5,
    d => d.counts.cliCalls = -1, d => d.counts.token = 'private',
  ]) {
    const d = sample();
    change(d);
    assert.throws(() => analyzeProfile(d, 'R1'));
  }
});

test('計時器涵蓋並行與失敗，不寫入操作內容或覆蓋舊輪', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recorder = createProfile('R1');
  const result = recorder.measure('A', 'planning', () => 'private');
  assert.throws(() => recorder.save(dir), /尚未結束/);
  const failed = recorder.measure('B', 'apiAction', () => { throw Error('private'); });
  await assert.rejects(failed, /private/);
  assert.equal(await result, 'private');
  assert.equal(recorder.save(dir).spanCount, 2);
  assert.throws(() => recorder.save(dir), /EEXIST/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'), /private/);
});

test('CLI 只讀取指定輪次，拒絕重複參數及缺少原件', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, 'run', 'profile', '--dir', dir, '--run-id', 'R1', ...args], { encoding: 'utf8' });
  assert.equal(run().status, 2);
  const file = path.join(dir, 'profile.json');
  fs.writeFileSync(file, JSON.stringify(sample()));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).coveredMs, 70);
  assert.equal(run('--dir', dir).status, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), sample());
});
