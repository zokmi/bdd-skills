import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { runPlaywrightCli } from '../scripts/lib/worktree-cli.mjs';
import { runDaily } from '../scripts/lib/daily-run.mjs';

const fixture = fileURLToPath(new URL('./quality-fixture.mjs', import.meta.url));

/** 同一筆訂單交替跑舊流程與日常入口，保留原有六項斷言。 */
async function runMode(mode, directory, url, db, expectedState) {
  const start = performance.now();
  let calls = 0;
  const session = 'bdd-bench-' + randomUUID();
  const ui = (...args) => {
    calls++;
    return runPlaywrightCli(session, args, { cwd: directory });
  };
  const go = 'await page.goto(' + JSON.stringify(url) + ');';
  const title = "if(await page.getByRole('heading').innerText()!=='Order 1')throw Error('heading');";
  const state = "if(await page.getByRole('status').innerText()!==" + JSON.stringify(expectedState) + ")throw Error('state');";

  try {
    const {profile} = await runDaily({dir:mkdtempSync(join(directory,'run-')),runId:session},async run=>{
      await run.phase('browserStart',()=>run.call(ui,'open'));
      try {
        if (mode === 'separate') {
          await run.phase('uiAction',async()=>{
            await run.call(ui,'goto', url);
            for (const check of [title, state]) await run.call(ui,'run-code', 'async page=>{' + check + '}');
          });
        } else if (mode === 'auto') {
          const observed = await run.readText({cli:ui,url:url+'/',checks:[
            {id:'heading',role:'heading',text:'Order 1'}, {id:'state',role:'status',text:expectedState},
          ]});
          assert.deepEqual(observed,[{id:'heading',actual:'Order 1'},{id:'state',actual:expectedState}]);
        } else {
          await run.phase('uiAction',()=>run.call(ui,'run-code', 'async page=>{' + go + title + state + '}'));
        }
      } finally {
        await run.call(ui,'close');
      }
      await run.phase('apiAction',async()=>{
        const response = await fetch(url + '/api/orders/1');
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^application\/json/);
        assert.deepEqual(await response.json(), { id: 1, state: 'paid' });
      });
      await run.phase('dbAction',async()=>{
        const query = spawn(process.execPath, [fixture, 'read', db]);
        let output = '';
        query.stdout.on('data', chunk => { output += chunk; });
        assert.equal((await once(query, 'close'))[0], 0);
        assert.deepEqual(JSON.parse(output), { id: 1, state: 'paid' });
      });
    });
    assert.equal(profile.counts.cliCalls,calls);
    assert.equal(calls,mode==='separate'?5:3);
    console.log(JSON.stringify({
      mode, ms: Math.round(performance.now() - start), cliCalls: calls, uiMs:profile.uiActionMs, browserMs:profile.browserStartMs,
      assertions: ['heading', 'state', 'status', 'schema', 'body', 'db'], status: 'PASSED', tokens: null,
    }));
  } catch (error) {
    console.log(JSON.stringify({ mode, ms: Math.round(performance.now() - start), cliCalls: calls, status: 'FAILED', error: error.message }));
    process.exitCode = 1;
  }
}

async function benchmark() {
  const requested = process.argv[2];
  assert.ok(!requested || ['separate', 'batch','auto','compare'].includes(requested));
  const expectedState = process.argv[3] === 'wrong-state' ? 'pending' : 'paid';
  const directory = mkdtempSync(join(tmpdir(), 'bdd-compare-'));
  const db = join(directory, 'orders.sqlite');
  const server = spawn(process.execPath, [fixture, 'serve', db]);
  const serverClosed = new Promise(resolve => server.once('close', resolve));
  try {
    const lines = createInterface({ input: server.stdout });
    const [port] = await Promise.race([
      once(lines, 'line'),
      once(server, 'exit').then(([code]) => { throw new Error('Fixture exited before startup with ' + code); }),
    ]);
    const url = 'http://127.0.0.1:' + port;
    const rounds = Number(process.argv[3] ?? 3);
    if (requested==='compare') assert.ok(Number.isInteger(rounds) && rounds>0 && rounds<=100);
    const modes = requested==='compare' ? Array.from({length:rounds},(_,i)=>i%2?['auto','separate']:['separate','auto']).flat()
      : requested ? [requested] : ['separate', 'batch', 'batch', 'separate', 'separate', 'batch'];
    for (const mode of modes) {
      await runMode(mode, directory, url, db, expectedState);
      if (process.exitCode) break;
    }
  } finally {
    server.kill();
    await serverClosed;
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  await benchmark();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
