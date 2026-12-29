import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { contractExample } from './contract-example.mjs';
import { fixture } from './verification-fixture.mjs';
import { appendEvent, hash, initRegistry, readRegistry } from '../scripts/lib/run-registry.mjs';
import { runQuery } from '../scripts/lib/run-query.mjs';

import { dispatchClaim, verifyReadClaim } from '../scripts/lib/run-dispatch.mjs';

/** 建立本輪核准原件並取得實際寫入內容的指紋。 */
function write(file, value) {
  const bytes = JSON.stringify(value);
  fs.writeFileSync(file, bytes);
  return hash(bytes);
}

/** 用獨立的本機版控與登記簿產生真實單組調度預覽。 */
function preview(t, apiOrigin, multiple = false) {
  const { repo, output: dir, base: head } = fixture(t);
  const previous = process.env.BDD_RUN_REGISTRY_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.BDD_RUN_REGISTRY_DIR;
    else process.env.BDD_RUN_REGISTRY_DIR = previous;
  });
  process.env.BDD_RUN_REGISTRY_DIR = path.join(dir, 'registry');
  const { registryId } = initRegistry();
  const runId = 'R1', group = 'daily', revision = { head, dirtySha256: null };
  const engineeringChecks = [{ id: 'daily-check', path: 'readme', action: '查詢', expected: '通過', evidence: '報告' }];
  const extra = { ...engineeringChecks[0], id:'extra-check' };
  const selection = path.join(dir, 'selection.json');
  const sha256 = write(selection, { issueScope: 'batch', issue: '0', runId, repo, base: head, head, revision,
    level: 'TARGETED', bddStatus: 'PENDING', staticPassed: true, basis: '測試', selected: [], paths: ['readme'],
    engineeringChecks: multiple ? [...engineeringChecks, extra] : engineeringChecks });
  const plan = path.join(dir, 'approved-plan.json');
  const approvedPlanSha256 = write(plan, { contractVersion: 3, runId, scope: 'batch', selections: [{ path: selection, sha256 }],
    groups: [{ groupId: group, repo, revision, scenarios: [], engineeringChecks },
      ...(multiple ? [{ groupId:'extra', repo, revision, scenarios:[], engineeringChecks:[extra] }] : [])] });
  const outputDir = path.join(dir, 'groups', group);
  const a = { ...contractExample('assignment'), runId, groupId: group, scenarios: [], engineeringChecks, outputDir,
    approvedPlan: { path: plan, sha256: approvedPlanSha256 } };
  Object.assign(a.target, { repo, workDir: repo, head });
  if (apiOrigin) Object.assign(a.environment, { apiUrl: apiOrigin, databaseTarget: 'sandbox' });
  const folder = path.join(outputDir, 'coordination', 'attempt-1');
  fs.mkdirSync(folder, { recursive: true });
  const assignment = path.join(folder, 'assignment.json');
  const assignmentSha256 = write(assignment, a);
  const state = path.join(dir, 'run-state.json');
  write(state, { contractVersion: 1, runId, approvedPlanSha256, review: 'PASS',
    observedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 600000).toISOString(),
    coordination: { version: 1, allParticipants: true, registryId, targets: { 'api-5410': 'service', 'race-group-ui': 'data' } },
    groups: [{ groupId: group, attempt: 1, activity: 'idle', stageReady: true, authorized: true, assignmentSha256,
      role: a.account.role, serviceVersion: a.target.serviceVersion, readyResources: a.resources.map(r => r.id), preconditionsVerified: true }] });
  const common = ['--dir', dir, '--run-id', runId];
  if (multiple) {
    const other = structuredClone(a);
    other.groupId = 'extra';
    other.agent = 'bdd_extra';
    other.engineeringChecks = [extra];
    other.outputDir = path.join(dir, 'groups', 'extra');
    other.browser.isolationId = 'other-browser';
    other.resources = other.resources.filter(item => item.type !== 'data');
    other.dataScope = [];
    other.environment.writeAuthorized = false;
    const second = path.join(other.outputDir, 'coordination', 'attempt-1');
    fs.mkdirSync(second, { recursive:true });
    const row = JSON.parse(fs.readFileSync(state));
    row.groups.push({ ...row.groups[0], groupId:'extra', assignmentSha256:write(path.join(second, 'assignment.json'), other),
      readyResources:other.resources.map(item => item.id) });
    write(state, row);
  }
  let result;
  const code = runQuery(['schedule', ...common, '--slots', '1', '--preview'], row => { result = row; });
  assert.equal(code, 0, JSON.stringify(result));
  assert.equal(result.selected[0]?.groupId, group);
  const session = { dir, runId, common };
  const packet = { seq: 2, action: 'dispatch', slots: 1, apply: result.token, group };
  return { repo, state, assignment, selection, result, session, packet, registryId, registry: () => readRegistry(registryId),
    dispatch: async changes => dispatchClaim(session, { ...packet, ...changes }) };
}

/** 在第一筆登記已發布且下一筆尚未核對時模擬外部變動。 */
function afterClaim(t, change) {
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (source, destination) => {
    link(source, destination);
    if (path.basename(destination) === '000000000001.json') change();
  });
}

test('唯讀管線只借用派工指定的版本和資料庫，不符時連健康查詢都不能送出', async t => {
  const { createServer } = await import('node:http');
  const { workflowCommand } = await import('../scripts/lib/workflow-cli.mjs');
  const identity = { runId:'R1', version:'build-5410-1', databaseTarget:'sandbox',
    instance:'144cae00-693f-4cd7-a054-bac7862afdeb' };
  let calls = 0, interrupt;
  const server = createServer((req, res) => {
    calls++;
    if (req.url === '/health') interrupt?.();
    res.writeHead(200, { 'Content-Type':'application/json' });
    res.end(JSON.stringify({ ready:true, ...identity }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.4', resolve));
  t.after(() => server.close());
  const target = 'http://127.0.0.4:' + server.address().port;
  const f = preview(t, target);
  const { start } = await f.dispatch();
  const dir = path.dirname(f.state);
  const observed = JSON.parse(fs.readFileSync(f.state));
  observed.groups[0].activity = 'running';
  write(f.state, observed);
  const file = path.join(dir, 'workflow.json');
  write(file, { version:1, runId:'R1', kind:'workflow',
    spec:{ api:{ target, role:'none', requests:[{ path:'/list', status:200 }] } } });
  /** 預覽與套用使用相同的參數，服務回應與核准指派必須各自核對。 */
  async function execute(reuse) {
    let token;
    const active = { group:'daily', id:start.claimId };
    const args = ['execute','--run-id','R1','--dir',dir,'--file',file];
    const tail = ['--','--url',target + '/health','--expect','ready','--verified','native','--reuse',JSON.stringify(reuse)];
    await workflowCommand('run', [...args,'--preview',...tail], { active, emit: row => { token = row.token; } });
    return workflowCommand('run', [...args,'--apply',token,...tail], { active, emit: () => {} });
  }
  await assert.rejects(execute({ ...identity, version:'other' }));
  await assert.rejects(execute({ ...identity, databaseTarget:'other' }));
  assert.equal(calls, 0);
  assert.equal(await execute(identity), 0);
  assert.equal(calls, 2);
  interrupt = () => appendEvent(f.registry(), { action:'interrupt', claimId:start.claimId });
  const code = await execute(identity);
  assert.equal(calls, 3, '健康檢查中斷後不得進入下一個 API 階段');
  assert.equal(code, 1);
});

test('多輪只接受唯一核准組，單一名額不能掩蓋另一組', async t => {
  const f = preview(t, undefined, true);
  await assert.rejects(async () => dispatchClaim(f.session, f.packet, { registryId:f.registryId }));
  assert.equal(f.registry().sequence, 1);
  assert.equal((await f.dispatch()).start.groupId, 'daily');
});

test('唯讀派工核對 UI 及測資租戶、角色、來源與資料範圍', async t => {
  const origin = 'http://127.0.0.4:8192';
  const f = preview(t, origin);
  const { start } = await f.dispatch();
  const observed = JSON.parse(fs.readFileSync(f.state));
  Object.assign(observed.groups[0], { activity:'running', tenant:'alpha' });
  write(f.state, observed);
  const active = { group:'daily', id:start.claimId };
  const scope = { api:origin + '/fixtures/', url:'http://localhost:4200/', databaseTarget:'sandbox',
    role:'organizer', tenant:'alpha', dataScope:['race-group-ui'] };
  const ui = { url:scope.url, tenant:'alpha', version:'build-5410-1' };
  /** 使用同一派工核對各種查詢範圍，無須實際連線。 */
  const check = spec => verifyReadClaim({ ...f.session, spec }, active);
  check({ fixture:{ scope }, ui });
  assert.throws(() => check({ ui:{ ...ui, tenant:'beta' } }));
  for (const change of [{ role:'admin' }, { tenant:'beta' }, { dataScope:['other'] }, { api:'http://127.0.0.4:9999/fixtures/' }]) {
    assert.throws(() => check({ fixture:{ scope:{ ...scope, ...change } } }));
  }
});

test('唯讀管線預覽後中斷或過期不發送請求，有效執行權才可套用', async t => {
  const { createServer } = await import('node:http');
  const { workflowCommand } = await import('../scripts/lib/workflow-cli.mjs');
  let requests = 0;
  const server = createServer((req, res) => { requests++; res.end('ok'); });
  await new Promise(resolve => server.listen(0, '127.0.0.4', resolve));
  t.after(() => server.close());
  const target = 'http://127.0.0.4:' + server.address().port;
  const f = preview(t, target);
  const { start } = await f.dispatch();
  const dir = path.dirname(f.state);
  const observation = JSON.parse(fs.readFileSync(f.state));
  observation.groups[0].activity = 'running';
  write(f.state, observation);
  const manifest = path.join(dir, 'workflow.json');
  write(manifest, { version: 1, runId: 'R1', kind: 'workflow',
    spec: { api: { target, role: 'none', requests: [{ path: '/health', status: 200 }] } } });
  const args = ['execute','--run-id','R1','--dir',dir,'--file',manifest];
  let token;
  const active = { group: 'daily', id: start.claimId };
  await workflowCommand('run', [...args,'--preview'], { active, emit: result => { token = result.token; } });
  /** 固定預覽及執行權，不讓測試變更指令參數。 */
  const apply = () => workflowCommand('run', [...args,'--apply',token], { active, emit: () => {} });
  write(f.state, { ...observation, validUntil: new Date(0).toISOString() });
  await assert.rejects(apply);
  assert.equal(requests, 0);
  write(f.state, observation);
  assert.equal(await apply(), 0);
  assert.equal(requests, 1);
  appendEvent(f.registry(), { action: 'interrupt', claimId: active.id });
  await assert.rejects(apply);
  assert.equal(requests, 1);
});

test('dispatch 只用本次預覽領取及開始，登記與回執可沿用單步復原', async t => {
  const f = preview(t);
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (typeof file === 'string' && path.basename(file) === 'assignment.json') reads++;
    return read(file, ...args);
  });
  const { claim, start } = await f.dispatch();
  assert.ok(reads > 0 && reads <= 4, '領取與開始各讀取、驗證原件一次，實讀次數 ' + reads);
  const { claimId } = start;
  assert.deepEqual(claim, { schemaVersion: 1, runId: 'R1', approvedPlanSha256: f.result.approvedPlanSha256,
    claims: [{ ...f.result.selected[0], claimId, sequence: 1, next: 'start' }], status: 'claimed' });
  assert.deepEqual(start, { action: 'start', runId: 'R1', groupId: 'daily', attempt: 1, claimId, sequence: 2, outcome: undefined });
  const held = f.registry().claims.get(claimId);
  assert.equal(held.phase, 'start');
  assert.ok(held.locks.some(lock => lock.exclusive));
  await assert.rejects(f.dispatch());
  assert.equal(f.registry().sequence, 3);
});

test('dispatch 領取後若其他輪次插入登記，不得自動改用新序號開始', async t => {
  const f = preview(t);
  afterClaim(t, () => appendEvent(f.registry(),
    { action: 'claim', claimId: 'peer', runId: 'R2', groupId: 'other', locks: [] }));
  await assert.rejects(f.dispatch());
  const registry = f.registry();
  assert.equal(registry.sequence, 3);
  assert.deepEqual([...registry.claims.values()].map(c => c.phase), ['claim', 'claim']);
});

test('dispatch 拒絕錯組、錯誤名額、過期預覽與已變更的核准原件且不占用', async t => {
  const f = preview(t);
  for (const change of [{ group: 'Daily' }, { slots: 2 }, { apply: '0'.repeat(64) }]) {
    await assert.rejects(f.dispatch(change));
    assert.equal(f.registry().sequence, 1);
  }
  fs.appendFileSync(f.selection, ' ');
  await assert.rejects(f.dispatch());
  assert.equal(f.registry().sequence, 1);
});

for (const [label, change] of [
  ['觀察', f => fs.appendFileSync(f.state, ' ')],
  ['派工', f => fs.appendFileSync(f.assignment, ' ')],
  ['候選版本', f => fs.appendFileSync(path.join(f.repo, 'readme'), ' ')],
]) {
  test('dispatch 領取後若' + label + '改變則保留執行權，不開始或重試', async t => {
    const f = preview(t);
    afterClaim(t, () => change(f));
    await assert.rejects(f.dispatch());
    const registry = f.registry();
    assert.equal(registry.sequence, 2);
    assert.equal([...registry.claims.values()][0].phase, 'claim');
  });
}
