import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildCliSnippet } from '../scripts/lib/routing.mjs';
import { buildUiSnippet } from '../scripts/ui-actions.mjs';

// 僅在隔離 loopback 測試頁驗證工具，不連線業務系統。
const { chromium } = await import(process.argv[2] ? pathToFileURL(process.argv[2]) : 'playwright');
let writes = 0;
let saved;
const server = createServer(async (req, res) => {
  if (req.url === '/save' && req.method === 'POST') {
    writes++;
    let body = '';
    for await (const chunk of req) body += chunk;
    saved = JSON.parse(body);
    return res.end('ok');
  }
  if (req.url === '/read') return res.end(JSON.stringify(saved));
  res.setHeader('Content-Type', 'text/html');
  res.end(`<input id="titleField"><select id="area"><option>A</option><option>B</option></select>
    <button id="save">Save</button><button id="next">Next</button><button id="openForm">Open</button>
    <output></output><script>
    const trace = document.querySelector('output');
    save.onclick = async () => {
      await fetch('/save', { method:'POST', body:JSON.stringify([titleField.value, area.value]) });
      titleField.value = ''; area.value = 'A'; trace.textContent += 'received';
    };
    next.onclick = () => trace.textContent += 'clicked-';
    openForm.onclick = async () => {
      [titleField.value, area.value] = await (await fetch('/read')).json();
      trace.textContent += '-opened';
    };
    </script>`);
});
server.listen(0, '127.0.0.3');
await once(server, 'listening');
let browser;
try {
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage();
  const port = server.address().port;
  await vm.runInNewContext(buildCliSnippet({ ip: '127.0.0.3', apiPorts: [port] }), { URL })(page);
  await page.goto('http://localhost:' + port);
  const source = buildUiSnippet(async (page, ui) => {
    const rows = [{ locator: page.locator('#titleField'), value: 'test' },
      { locator: page.locator('#area'), type: 'select', value: 'B' }];
    await ui.fill(rows);
    const reply = await ui.clickAndWait(page.locator('#save'),
      r => r.method() === 'POST' && r.url().endsWith('/save'), { beforeRelease: page.locator('#next') });
    await page.getByText('clicked-received', { exact: true }).waitFor({ timeout: 3000 });
    await page.locator('#openForm').click();
    await page.getByText('clicked-received-opened', { exact: true }).waitFor({ timeout: 3000 });
    await ui.verify(rows);
    return reply;
  });
  const reply = await vm.runInNewContext(source, { setTimeout, clearTimeout })(page);
  assert.equal(reply.status, 200);
  assert.equal(writes, 1);
  assert.deepEqual(Array.from(reply.events, e => e.step), ['request', 'held', 'clicked', 'response']);
  console.log({ writes, ...reply });
  await page.reload();
  const form = buildUiSnippet(async (page, ui) => ui.saveAndReopen({
    rows: [{ locator: page.locator('#titleField'), value: 'second' },
      { locator: page.locator('#area'), type: 'select', value: 'B' }],
    save: page.locator('#save'), match: r => r.method() === 'POST' && r.url().endsWith('/save'),
    saved: page.getByText('received', { exact: true }), reopen: page.locator('#openForm'),
    loaded: page.getByText('received-opened', { exact: true }),
  }));
  const second = await vm.runInNewContext(form, { setTimeout, clearTimeout })(page);
  assert.equal(second.verified, 2);
  assert.equal(writes, 2);
  console.log({ writes, ...second });
} finally {
  await browser?.close();
  server.close();
}
