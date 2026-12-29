import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { runDynamic } from '../scripts/lib/ui-dynamic.mjs';

/** 模擬具名 CLI 傳回的導覽計時，不啟動瀏覽器或發出 HTTP 請求。 */
async function sample(documentMs, index = 0) {
  const batches = ['first', 'plain', 'again'].map((id, i) => ({
    id, ...(i === 2 && { visit: '/next' }), steps: [{ id: 'item', action: 'visible', selector: 'p' }],
  }));
  const results = batches.map(({ id }, i) => ({
    id, rows: [{ id: 'item', passed: true }], ...(index === i && { documentMs }),
  }));
  const port = new EventEmitter();
  port.postMessage = () => port.emit('message', true);
  const replies = ['10000000-1234-4123-8123-123456789abc', results];
  return runDynamic({ batches, target: { url: 'http://127.0.0.4:5100/start' }, port, setPhase() {},
    open: async () => ({ name: 'unit', runCode: async () => ({ result: JSON.stringify(replies.shift()) }), async close() {} }) });
}

test('只有首次導覽與 visit 的成功回執可攜帶非負整數文件可見耗時', async () => {
  for (const i of [0, 2]) {
    const result = await sample(i, i);
    assert.equal(result[i].evidence.documentMs, i);
    assert.ok(!Object.hasOwn(result[1].evidence, 'documentMs'));
  }
  await assert.rejects(sample(3, 1));
  for (const value of [-1, 0.3, null, '25', Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(sample(value));
});
