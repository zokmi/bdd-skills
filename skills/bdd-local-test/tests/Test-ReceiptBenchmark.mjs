import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { createUiPreparation, finishUiPreparation, acknowledgeUiAgent, waitForUiPreparation } from '../scripts/lib/ui-preparation.mjs';

/** 實際寫入獨立回執。以同一程序單調時鐘量測從開始發布到主執行緒驗完的延遲。 */
async function publish({ ticket, offset }) {
  await delay(offset);
  const start = performance.now();
  acknowledgeUiAgent(ticket,'ready');
  parentPort.postMessage({start,groupId:ticket.groupId});
}

/** 固定五種發布時機，環境已就緒，計時不含模型排隊及工作執行緒啟動。 */
async function benchmark() {
  const root = mkdtempSync(join(tmpdir(),'bdd-receipts-'));
  const worker = new Worker(new URL(import.meta.url));
  try {
    await once(worker,'message');
    for (let i=0;i<25;i++) {
      const offset = [5,25,45,65,85][i%5];
      const groupId = 'g'+i;
      const ticket = createUiPreparation(root,{runId:'wait',groupId,session:groupId,version:'v1',attempt:1});
      finishUiPreparation(ticket,'ready');
      const message = once(worker,'message');
      const start = performance.now();
      const pending = waitForUiPreparation(ticket,5000,undefined,true).then(result=>({result,end:performance.now()}));
      worker.postMessage({ticket,offset});
      const [{result,end},[sent]] = await Promise.all([pending,message]);
      assert.equal(result.status,'ready');
      assert.equal(sent.groupId,groupId);
      assert.ok(end>=sent.start && sent.start>=start);
      console.log(JSON.stringify({offset,waitMs:end-start,receiptMs:end-sent.start}));
    }
  } finally {
    await worker.terminate();
    rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
}

if (isMainThread) await benchmark();
else {
  parentPort.on('message',publish);
  parentPort.postMessage('ready');
}
