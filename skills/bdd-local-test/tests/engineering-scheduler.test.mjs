import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { contractExample } from './contract-example.mjs';
import { scheduleEngineering } from '../scripts/lib/engineering-scheduler.mjs';

/** 寫入測試原件並取得對應雜湊。 */
function write(file, obj) {
  const data = JSON.stringify(obj);
  fs.writeFileSync(file, data);
  return createHash('sha256').update(data).digest('hex');
}

/** 由正式批次入口建立獨立的工程派工。 */
function fixture(t, agents = ['A','A','A'], edit = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runId = 'R';
  const plan = path.join(dir, 'plan.json');
  const approvedPlan = { path: plan, sha256: write(plan, { runId, agents }) };
  const groups = agents.map((agent, i) => {
    const groupId = 'G' + i;
    const a = { ...contractExample('assignment'), runId, groupId, agent, approvedPlan, scenarios: [],
      environment: { uiUrl: null, apiUrl: null, databaseTarget: null, writeAuthorized: false, confirmationBasis: '工程' },
      account: { role: null, credentialRef: null }, browser: { tool: null, isolationId: null, chromiumArg: null },
      resources: [], dataScope: [], engineeringChecks: [{ id: groupId, path: 'x', action: '測試', expected: '通過', evidence: '報告' }] };
    edit(a, i);
    const assignmentSha256 = write(path.join(dir, groupId + '.json'), a);
    return { groupId, assignmentSha256, attempt: 1, environmentRefs: ['build'], fixtureRefs: [], engineeringChecks: [groupId] };
  });
  const file = path.join(dir, 'batch.json');
  write(file, { version: 1, runId, groups });
  const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));
  const args = [cli, 'run', 'handoff', '--dir', dir, '--run-id', runId];
  const { tickets } = JSON.parse(execFileSync(process.execPath, [...args, '--batch', file]));
  return { jobs: tickets.map(ticket => ({ ticket, assignmentFile: path.join(dir, ticket.groupId + '.json') })),
    plan, report: () => JSON.parse(execFileSync(process.execPath, args)) };
}

/** 只記執行順序，方便模擬延遲與失敗。 */
function factory(log, run = () => true) {
  return agent => {
    log.push('open-' + agent);
    return {
      prepare(summary) { log.push('prepare-' + summary.groupId); },
      async execute(ids, summary) {
        log.push('execute-' + summary.groupId);
        return [{ id: ids[0], passed: await run(summary.groupId) }];
      },
      close() { log.push('close-' + agent); },
    };
  };
}

test('同一代理共用執行端，每組仍各自核對、查回、計時且不得重送', async t => {
  const { jobs, report } = fixture(t);
  const log = [];
  const open = factory(log);
  const result = await scheduleEngineering(jobs, { open, limit: 2 });
  assert.deepEqual(result.map(row => row.reused), [false,true,true]);
  assert.deepEqual(log, ['open-A','prepare-G0','execute-G0','prepare-G1','execute-G1','prepare-G2','execute-G2','close-A']);
  assert.ok(report().groups.every(g => g.steps.engineering.count === 1 && g.readMs !== null));
  await assert.rejects(scheduleEngineering(jobs, { open }));
  assert.equal(log.length, 8);
});

test('整批預檢只讀一次同版清單，送出與執行邊界仍逐組重讀',async t=>{
  const {jobs,plan}=fixture(t);
  const read=fs.readFileSync;
  let reads=0;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    if(file===plan) reads++;
    return read(file,...args);
  });
  const rows=await scheduleEngineering(jobs,{open:factory([])});
  assert.equal(reads,1+2*jobs.length);
  assert.ok(rows.every(r=>r.status==='passed'));
});

test('有空位就派下一代理，同組序列，輸出保留原順序', async t => {
  const { jobs } = fixture(t, ['A','B','A','C']);
  const log = [];
  let unblock;
  const barrier = new Promise(resolve => { unblock = resolve; });
  const open = factory(log, async id => {
    if (id === 'G0') await barrier;
    if (id === 'G3') unblock();
    return true;
  });
  const result = await scheduleEngineering(jobs, { limit: 2, open });
  assert.deepEqual(result.map(r => r.groupId), ['G0','G1','G2','G3']);
  assert.ok(log.indexOf('close-B') < log.indexOf('open-C'));
  assert.ok(log.indexOf('execute-G3') < log.indexOf('execute-G2'));
});

test('斷言失敗汰換執行端，例外停止該代理後續工作，獨立組繼續', async t => {
  const { jobs } = fixture(t, ['A','A','A','B']);
  const log = [];
  const open = factory(log, id => {
    if (id === 'G1') throw Error('private-error');
    return id !== 'G0';
  });
  const result = await scheduleEngineering(jobs, { open });
  assert.deepEqual(result.map(r => r.status), ['failed','blocked','not-started','passed']);
  assert.equal(log.filter(s => s === 'close-A').length, 2);
  assert.ok(!JSON.stringify(result).includes('private-error'));
  assert.ok(!fs.existsSync(path.join(jobs[2].ticket.workerDir, 'sent.json')));
});

test('版本、身分變更不得共用，核准原件改變會阻止後續送出', async t => {
  const { jobs, plan } = fixture(t, undefined, (a,i) => { if (i === 1) a.target.serviceVersion = 'new'; });
  const log = [];
  const open = factory(log, id => {
    if (id === 'G1') write(plan, {});
    return true;
  });
  const result = await scheduleEngineering(jobs, { open });
  assert.equal(log.filter(s => s === 'open-A').length, 2);
  assert.deepEqual(result.map(r => r.status), ['passed','passed','blocked']);
  assert.ok(!fs.existsSync(path.join(jobs[2].ticket.workerDir, 'sent.json')));
});

test('準備期間原件改變不可執行，清理異常仍保留逐項結果', async t => {
  const { jobs } = fixture(t, ['A','A','B']);
  const log = [];
  const open = agent => {
    const worker = factory(log)(agent);
    if (agent === 'A') worker.prepare = () => fs.appendFileSync(jobs[0].assignmentFile, ' ');
    else worker.close = () => { throw Error('cleanup'); };
    return worker;
  };
  const [a,b,c] = await scheduleEngineering(jobs, { open });
  assert.equal(a.stage, 'verify');
  assert.equal(b.status, 'not-started');
  assert.equal(c.status, 'blocked');
  assert.equal(c.cleanupFailed, true);
  assert.equal(c.rows[0].passed, true);
  assert.ok(!log.includes('execute-G0'));
});

test('不同角色須重開，開啟失敗時不重派', async t => {
  const { jobs } = fixture(t, ['A','A','B'], (a,i) => { if (i === 1) a.account.role = 'guest'; });
  const log = [];
  const open = agent => {
    if (agent === 'B') throw Error('private');
    return factory(log)(agent);
  };
  const result = await scheduleEngineering(jobs, { open });
  assert.equal(result[1].reused, false);
  assert.equal(result[2].stage, 'open');
  assert.equal(log.filter(s => s === 'close-A').length, 2);
});

test('關閉失敗保留該名額，未派送項目保持可核對', async t => {
  const { jobs } = fixture(t, ['A','B']);
  const log = [];
  const open = agent => ({
    ...factory(log)(agent),
    close() { throw Error('still running'); },
  });
  const [a,b] = await scheduleEngineering(jobs, { open, limit: 1 });
  assert.equal(a.cleanupFailed, true);
  assert.equal(b.status, 'not-started');
  assert.ok(!log.includes('open-B'));
  assert.ok(!fs.existsSync(path.join(jobs[1].ticket.workerDir, 'sent.json')));
});

test('空清單、重複、錯輪、缺版本或超過席位上限都不派工', async t => {
  const { jobs } = fixture(t);
  const log = [];
  const open = factory(log);
  for (const limit of [0, 1.5, 129]) await assert.rejects(scheduleEngineering(jobs, { limit, open }));
  for (const input of [[], [jobs[0],jobs[0]], [{ ...jobs[0], ticket: { ...jobs[0].ticket, runId:'wrong' }}]]) {
    await assert.rejects(scheduleEngineering(input, { open }));
  }
  const dirty = fixture(t, ['A'], a => { a.target.head = null; });
  await assert.rejects(scheduleEngineering(dirty.jobs, { open }));
  assert.deepEqual(log, []);
});
