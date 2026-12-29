import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { sessionCommand, pipelineCommand } from '../scripts/lib/run-session.mjs';
import { scopeGrants } from '../scripts/lib/pipeline-options.mjs';

/** 建立兩個私有目錄與共用的測試登記。 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bdd-pipeline-'));
  const before = { ...process.env };
  const registry = join(root, 'registry');
  process.env.BDD_RUN_REGISTRY_DIR = registry;
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
    rmSync(root, { recursive: true, force: true });
  });
  const queue = ['first', 'next'].map(runId => {
    const dir = join(root, runId);
    mkdirSync(dir);
    return { dir, runId };
  });
  const args = ['--rounds', '2', '--queue', JSON.stringify(queue)];
  return { queue, args, registry };
}

/** 以實際的 JSONL 封包及空行尾測試部分執行時的退出碼。 */
function input(...rows) {
  return Readable.from(rows.map(row => Buffer.from(JSON.stringify(row) + '\n')));
}

test('多輪入口先拒絕重複輪次、目錄、越界輪數、注入及錯誤環境，不能先登記', async t => {
  const { queue: [a,b], args, registry } = fixture(t);
  for (const q of [[a,a], [a,{ ...b, dir:a.dir }], [a,{ ...b, runId:a.runId }], [a,{ ...b, env:{} }], [a]]) {
    await assert.rejects(pipelineCommand([...args.slice(0, 3), JSON.stringify(q)], input()));
  }
  for (const more of [['--rounds','2'], ['--allow-write'], ['--warm-ui'], ['--workflow','work.json'], ['--prepare']]) {
    await assert.rejects(pipelineCommand([...args,...more], input()));
  }
  assert.equal(existsSync(registry), false);
});

test('接續輪未獲前輪結案不能登記，提前 EOF 必須失敗並還原環境', async t => {
  const { args, registry } = fixture(t);
  process.env.BDD_ROUND_2_UI_TOKEN = 'canary-next';
  process.env.BDD_UI_TOKEN = 'canary-first';
  const out = [];
  let visible;
  const code = await pipelineCommand(args, input({ seq:1, runId:'first', action:'init' },
    { seq:1, runId:'next', action:'init' }), row => {
      out.push(row);
      visible = process.env.BDD_ROUND_2_UI_TOKEN;
    });
  assert.equal(code, 2);
  assert.equal(out[0].code, 0);
  assert.ok(out[0].result.registryId);
  assert.equal(out[1].error, 'session-stopped');
  assert.equal(existsSync(registry), true);
  assert.equal(visible, undefined);
  assert.equal(process.env.BDD_UI_TOKEN, 'canary-first');
  assert.equal(process.env.BDD_ROUND_2_UI_TOKEN, 'canary-next');
  assert.ok(!JSON.stringify(out).includes('canary'));
});

test('多輪入口不接受其他輪次、略過登記、半途 EOF 或未預覽調度', async t => {
  const { args, registry } = fixture(t);
  for (const packet of [{seq:1, action:'init'}, {seq:1, action:'init',runId:'next'},
    {seq:1,action:'dispatch',runId:'first',apply:'a'.repeat(64),slots:1,group:'daily'}]) {
    assert.equal(await pipelineCommand(args, input(packet), () => {}), 2);
    assert.equal(existsSync(registry), false);
  }
  assert.equal(await pipelineCommand(args, input({seq:1,runId:'first',action:'init'}), () => {}), 2);
});

test('輪次授權只讀取預先指定的變數，缺少權限不沿用舊值，不允許巢狀覆寫', t => {
  fixture(t);
  process.env.BDD_API_TOKEN = 'canary-a';
  process.env.BDD_UI_TOKEN = 'canary-ui';
  process.env.BDD_ROUND_2_API_TOKEN = 'canary-b';
  process.env.BDD_ROUND_2_RUN_REGISTRY_DIR = 'wrong';
  const scope = scopeGrants();
  try {
    scope.enter(0);
    assert.equal(process.env.BDD_API_TOKEN, 'canary-a');
    assert.equal(process.env.BDD_ROUND_2_API_TOKEN, undefined);
    assert.throws(scopeGrants);
    scope.enter(1);
    assert.equal(process.env.BDD_API_TOKEN, 'canary-b');
    assert.equal(process.env.BDD_UI_TOKEN, undefined);
    assert.notEqual(process.env.BDD_RUN_REGISTRY_DIR, 'wrong');
    scope.enter(2);
    assert.equal(process.env.BDD_API_TOKEN, undefined);
  } finally { scope.restore(); }
  assert.equal(process.env.BDD_ROUND_2_API_TOKEN, 'canary-b');
});

test('多輪啟動拒絕錯誤參數與私有路徑且不回顯內容', async t => {
  const { args, queue } = fixture(t);
  for (const inputArgs of [[...args, '--canary-secret'], [...args.slice(0, 3),
    JSON.stringify([queue[0], { ...queue[1], dir:join(queue[1].dir, 'canary-secret') }])]]) {
    await assert.rejects(pipelineCommand(inputArgs, input()), err => !err.message.includes('canary-secret'));
  }
});

test('跨輪登記容許合法追加，拒絕回復至結案前或同序號改寫', async t => {
  const { registry } = fixture(t);
  const { appendEvent, initRegistry, readRegistry, pinFinish } = await import('../scripts/lib/run-registry.mjs');
  const { registryId } = initRegistry();
  /** 以同一領取碼追加有效歷史。 */
  const append = action => appendEvent(readRegistry(registryId), { action, claimId:'first' });
  appendEvent(readRegistry(registryId), { action:'claim', claimId:'first', runId:'first', locks:[] });
  append('start');
  append('finish');
  const check = pinFinish({ sequence:3, claimId:'first' });
  appendEvent(readRegistry(registryId), { action:'claim', claimId:'other', runId:'second', locks:[] });
  check();
  const file = join(registry, '000000000003.json');
  writeFileSync(file, '{}');
  assert.throws(check);
  rmSync(file);
  assert.throws(check);
});

test('啟用自動分析前拒絕覆寫已有計時檔，舊單輪仍維持原契約', async t => {
  const { queue:[a], registry } = fixture(t);
  writeFileSync(join(a.dir,'profile.json'), '{}');
  const args = ['--dir',a.dir,'--run-id',a.runId];
  await assert.rejects(sessionCommand([...args,'--auto-explain'],input()), /計時/);
  assert.equal(existsSync(registry), false);
  assert.equal(await sessionCommand(args,input({seq:1,action:'init'}), () => {}), 0);
});

test('預熱佇列必須依序逐輪比對代碼，借用模式不能代替擁有者啟動', async t => {
  const { args, registry } = fixture(t);
  const service = ['--url','http://127.0.0.4:8319/health','--expect','ready','--verified','native','--reuse',
    JSON.stringify({runId:'first',version:'version1',databaseTarget:'a',instance:'6dcf266e-8e9b-4333-94ac-2d42fb3e747e'})];
  await assert.rejects(pipelineCommand([...args,'--prepare','--workflow','workflow.json','--',...service],input()));
  assert.equal(existsSync(registry), false);
});
