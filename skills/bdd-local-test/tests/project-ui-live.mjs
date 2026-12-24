import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { buildProjectUi, loginArgs } from '../scripts/lib/project-ui.mjs';
import { loginCode, withCredential } from '../scripts/lib/test-account.mjs';
import { createUiObserver } from '../scripts/ui-observer.mjs';

// 使用兩個乾淨 session 驗證同一份設定。刻意讓其他列的非主鍵欄位與目標相同。
const { chromium } = await import(process.argv[2] ? pathToFileURL(process.argv[2]) : 'playwright');
const profile = JSON.parse(readFileSync(new URL('../assets/examples/project-ui.json', import.meta.url)));
profile.page.required = '#permission-ready';
profile.page.busy = '.busy';
const saved = new Map();
const writes = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/items') return res.end(url.searchParams.get('id'));
  if (url.pathname.startsWith('/api/items/')) {
    const id = url.pathname.split('/').at(-1);
    if (req.method === 'PUT') {
      let body = '';
      for await (const chunk of req) body += chunk;
      saved.set(id, JSON.parse(body));
      writes.push(id);
    }
    return res.end(JSON.stringify(saved.get(id) ?? ['', 'A']));
  }
  res.setHeader('Content-Type', 'text/html');
  if (url.pathname === '/login') return res.end(`<form method="post" onsubmit="event.preventDefault(); location.href='/home'">
    <input required id="username"><input required type="password" id="password"><button type="submit">Go</button></form>`);
  res.end(`<input id="query"><button id="search">Search</button>
    <div class="busy">Loading</div><div class="busy">Waiting</div><div class="busy" hidden>Idle</div>
    <span id="permission-ready" hidden>Ready</span>
    <table id="items"><tbody></tbody></table>
    <div id="editor" hidden><input id="titleField"><select id="area"><option>A</option><option>B</option></select>
    <button id="save">Save</button></div><output id="saved" hidden>Saved</output>
    <script>
    const el = id => document.getElementById(id);
    const editor = el('editor');
    setTimeout(() => {
      el('permission-ready').hidden = false;
      document.querySelector('.busy').hidden = true;
    }, 75);
    setTimeout(() => { document.querySelectorAll('.busy')[1].hidden = true; }, 250);
    el('search').onclick = async () => {
      const id = await (await fetch('/api/items?id=' + encodeURIComponent(el('query').value))).text();
      const tbody = document.querySelector('tbody');
      tbody.replaceChildren();
      for (const key of ['other', id, ...(id === 'duplicate' ? [id] : [])]) {
        const row = tbody.insertRow();
        const cell = row.insertCell(); cell.className = 'item-id'; cell.textContent = key;
        row.insertCell().textContent = id;
        const edit = document.createElement('button'); edit.className = 'edit'; edit.textContent = 'Edit';
        row.insertCell().append(edit);
        edit.onclick = async () => {
          const data = await (await fetch('/api/items/' + key)).json();
          [el('titleField').value, el('area').value] = data;
          editor.dataset.id = key; editor.hidden = false; el('saved').hidden = true;
        };
      }
    };
    el('save').onclick = async () => {
      await fetch('/api/items/' + editor.dataset.id, { method:'PUT',
        body: JSON.stringify([el('titleField').value, el('area').value]) });
      editor.hidden = true; el('saved').hidden = false;
    };
    </script>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.argv[3] });
  // 以獨立頁面實際操作一次，從 DOM 與真實成功回應建立可重用設定。
  const first = await browser.newPage();
  const observer = createUiObserver(first, { origin, id: '31' });
  await first.goto(origin + '/login');
  await observer.login();
  await first.goto(origin + '/items');
  await first.locator('#query').fill('31');
  const query = first.waitForResponse(origin + '/api/items?id=31');
  await first.locator('#search').click();
  const edit = first.locator('tr').filter({ has: first.locator('.item-id', { hasText: '31' }) }).locator('button.edit');
  await edit.waitFor();
  await observer.search(await query);
  await edit.click();
  await first.locator('#titleField').waitFor();
  await observer.editor();
  assert.throws(() => observer.profile(), /尚未完成/);
  await first.locator('#titleField').fill('private-title');
  const update = first.waitForResponse(origin + '/api/items/31');
  await first.locator('#save').click();
  await first.locator('#saved').waitFor();
  await observer.saved(await update);
  const learned = observer.profile();
  observer.dispose();
  assert.doesNotMatch(JSON.stringify(learned), /private-title|31|127\.0\.0/);
  assert.equal(learned.login.passwordSelector, '#password');
  await first.reload();
  const replay = vm.runInNewContext(buildProjectUi(learned, 'save', origin, {
    id: '32', values: { titleField: 'updated', area: 'B' },
  }), { URL, setTimeout, clearTimeout });
  assert.equal((await replay(first)).verified, 2);
  assert.deepEqual(saved.get('32'), ['updated', 'B']);
  await first.close();
  for (const id of ['42', '55']) {
    const page = await browser.newPage();
    const args = loginArgs(profile, origin, { environment: 'isolated', tenant: 'demo',
      role: 'editor', account: 'sample', session: 'run-' + id });
    const options = { url: args[args.indexOf('--url') + 1] };
    for (const field of ['username', 'password', 'submit']) {
      options[field + 'Selector'] = args[args.indexOf('--' + field + '-selector') + 1];
    }
    await page.goto(options.url);
    // 僅測試一次性傳遞與表單定位，無須讀取使用者的認證管理員。
    const result = await withCredential(() => ({ username: randomUUID(), password: randomUUID() }),
      endpoint => vm.runInNewContext(loginCode(options, endpoint), { URL, fetch, AbortSignal })(page));
    assert.equal(result.status, 'submitted');
    await page.waitForURL(origin + '/home', { timeout: 3000 });
    /** 模擬具名 CLI 在不同 VM 載入新片段。 */
    const run = (action, input) => vm.runInNewContext(buildProjectUi(profile, action, origin, input),
      { URL, setTimeout, clearTimeout })(page);
    assert.equal((await run('open')).action, 'open');
    assert.equal(await page.locator('.busy:visible').count(), 0);
    assert.equal(await page.locator('#permission-ready').isVisible(), true);
    assert.equal((await run('search', { id })).status, 200);
    const input = { id, values: { title: 'item-' + id, area: 'B' } };
    assert.equal((await run('save', input)).verified, 2);
    await page.reload();
    assert.equal((await run('verify', input)).verified, 2);
    await page.reload();
    await assert.rejects(run('save', { ...input, id: 'duplicate' }), /strict mode|唯一命中/);
    await page.close();
  }
  assert.deepEqual(writes, ['31', '32', '42', '55']);
  assert.deepEqual(saved.get('42'), ['item-42', 'B']);
  assert.deepEqual(saved.get('55'), ['item-55', 'B']);
  console.log('首次擷取、跨筆重用及兩輪各寫入一次，重開及獨立查回正確，重複鍵零寫入');
} finally {
  await browser?.close();
  server.close();
}
