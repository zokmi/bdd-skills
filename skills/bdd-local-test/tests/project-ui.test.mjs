import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import { buildProjectUi, loginArgs, validateProfile } from '../scripts/lib/project-ui.mjs';
import { buildUiSnippet } from '../scripts/ui-actions.mjs';

const profile = JSON.parse(readFileSync(new URL('../assets/examples/project-ui.json', import.meta.url)));
const origin = 'http://localhost:3000';
const input = { id: '42', values: { title: 'sample' } };
const cli = fileURLToPath(new URL('../scripts/bdd.mjs', import.meta.url));

/** 以各自的工作目錄測試探索，不依賴開發機或外部專案。 */
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bdd-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, 'tests', 'bdd-ui');
  const run = (...args) => spawnSync(process.execPath, [cli, 'project-ui', ...args], { cwd: dir, encoding: 'utf8' });
  return { dir, folder, run };
}

test('自動探索只查當前專案，單一相符才產生片段，不自動登入', t => {
  const { dir, folder, run } = workspace(t);
  assert.equal(JSON.parse(run('discover').stdout).status, 'missing');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'one.json'), JSON.stringify(profile));
  writeFileSync(join(folder, 'two.json'), JSON.stringify({ version: 1, page: { path: '/orders', ready: '#order' } }));
  assert.equal(JSON.parse(run('discover').stdout).status, 'ambiguous');
  const args = ['open', '--origin', origin, '--output', 'one.js'];
  assert.equal(run(...args).status, 1);
  assert.equal(run(...args, '--page', '/orders').status, 0);
  assert.match(readFileSync(join(dir, 'one.js'), 'utf8'), /#order/);
  assert.equal(run('login', '--page', '/items', '--origin', origin).status, 1);
  assert.equal(JSON.parse(run('discover', '--page', '/missing').stdout).status, 'missing');
  assert.equal(JSON.parse(workspace(t).run('discover').stdout).status, 'missing');
});

test('同頁多份設定、格式錯誤與跨專案目錄均不推測，不輸出設定內容', t => {
  const { dir, folder, run } = workspace(t);
  mkdirSync(folder, { recursive: true });
  for (const file of ['a', 'b']) writeFileSync(join(folder, file + '.json'), JSON.stringify(profile));
  assert.equal(JSON.parse(run('discover', '--page', '/items').stdout).status, 'ambiguous');
  writeFileSync(join(folder, 'b.json'), '{"password":"private"}');
  const invalid = run('discover');
  assert.equal(JSON.parse(invalid.stdout).status, 'invalid');
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /private/);
  assert.equal(run('open', '--origin', origin, '--output', 'row.js').status, 1);
  const other = workspace(t);
  mkdirSync(join(other.dir, 'tests'));
  symlinkSync(folder, other.folder, process.platform === 'win32' ? 'junction' : 'dir');
  assert.notEqual(other.run('open', '--origin', origin, '--output', 'row.js').status, 0);
});

test('頁面等待條件採專案設定，拒絕空白遮罩和非字串條件', () => {
  const page = { ...profile.page, busy: '.loading', required: '#editable' };
  assert.doesNotThrow(() => validateProfile({ ...profile, page }));
  for (const bad of [{ busy: '' }, { required: true }, { busy: null }]) {
    assert.throws(() => validateProfile({ ...profile, page: { ...page, ...bad } }));
  }
});

test('自訂元件沿用純定位資料，特殊字元不會變成程式', async () => {
  const locators = { choose: 'a[data-text="甲"]; throw Error()', panel: '#dialog' };
  const p = validateProfile({ ...profile, locators });
  const source = buildUiSnippet(async (page, ui, controls) => controls.choose, p.locators);
  assert.equal(await vm.runInNewContext(source)({}), locators.choose);
  assert.throws(() => validateProfile({ ...profile, locators: { panel: ['#wrong'] } }));
  assert.throws(() => buildUiSnippet(async () => {}, { panel: () => {} }));
});

test('同份設定跨輪產生片段，不帶前輪的來源、欄位或登入定位器', () => {
  const first = buildProjectUi(profile, 'save', origin, input);
  const second = buildProjectUi(profile, 'search', 'http://127.0.0.3:4000', { id: '55' });
  assert.match(first, /sample/);
  assert.doesNotMatch(second, /sample|localhost:3000|#password/);
  assert.equal(typeof vm.runInNewContext(second), 'function');
});

test('無效設定、跨站路徑、過期格式與未登記欄位一律拒絕', () => {
  for (const bad of [{ version: 2 }, { password: 'private' },
    { page: { ...profile.page, path: '//example.org' } },
    { login: { ...profile.login, path: '/\\outside' } },
    { form: { ...profile.form, loaded: '#editor' } }]) {
    assert.throws(() => validateProfile({ ...profile, ...bad }));
  }
  for (const bad of [{ id: '../' }, { id: '42', values: {} }, { id: '42', values: { secret: 'private' } }]) {
    assert.throws(() => buildProjectUi(profile, 'save', origin, bad));
  }
  assert.throws(() => buildProjectUi(profile, 'search', origin, input));
  assert.throws(() => buildProjectUi(profile, 'save', 'http://example.org', input));
});

test('登入使用本輪完整範圍，設定只能提供定位器與相對路徑', () => {
  const scope = { environment: 'local', tenant: 'tenant', role: 'editor', account: 'primary', session: 'g1' };
  const args = loginArgs(profile, origin, scope);
  assert.equal(args[0], 'login');
  assert.equal(args[args.indexOf('--url') + 1], origin + '/login');
  assert.equal(args[args.indexOf('--password-selector') + 1], '#password');
  assert.throws(() => loginArgs(profile, origin, { ...scope, tenant: '' }));
});

test('CLI 初始化與產生只新增，不覆蓋既有專案設定或本輪腳本', t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [cli, 'project-ui', ...args, 'project.json'],
    { cwd: dir, encoding: 'utf8' });
  assert.equal(run('init').status, 0);
  assert.equal(run('init').status, 1);
  assert.equal(run('check').status, 0);
  writeFileSync(join(dir, 'input.json'), JSON.stringify(input));
  const args = ['save', '--origin', origin, '--input', 'input.json', '--output', 'row.js'];
  assert.equal(run(...args).status, 0);
  assert.equal(run(...args).status, 1);
  assert.match(readFileSync(join(dir, 'row.js'), 'utf8'), /sample/);
});

test('prepare 從可信片段建立最小頁面設定，跨輪沿用且不改寫既有檔案', t => {
  const { dir, run } = workspace(t);
  const src = "async page => {\n await page.waitForSelector('main .row');\n return 42;\n}";
  writeFileSync(join(dir, 'case.js'), src);
  const args = ['prepare', '--origin', origin, '--page', '/list', '--input', 'case.js', '--output'];
  const first = run(...args, 'first.js');
  assert.equal(first.status, 0, first.stderr);
  const { file, status } = JSON.parse(first.stdout);
  assert.equal(status, 'created');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, file))), {
    version: 1, page: { path: '/list', ready: 'main .row >> nth=0' }
  });
  assert.equal(JSON.parse(run(...args, 'again.js').stdout).status, 'matched');
  assert.equal(run(...args, 'first.js').status, 1);
  assert.equal(readFileSync(join(dir, 'case.js'), 'utf8'), src);
  assert.equal(typeof vm.runInNewContext(readFileSync(join(dir, 'again.js'), 'utf8')), 'function');
});

test('prepare 遇動態或多重訊號、含查詢值路徑與無效目錄都不落設定', t => {
  const { dir, folder, run } = workspace(t);
  const prepare = (body, path = '/') => {
    writeFileSync(join(dir, 'case.js'), 'async page => {\n' + body + '\n}');
    return run('prepare', '--origin', origin, '--page', path, '--input', 'case.js', '--output', 'out.js');
  };
  const ready = "await page.waitForSelector('#list');";
  for (const body of [ready + '\n' + ready, "await page.waitForSelector('#id123');",
    "await page.waitForSelector('[value=secret]');", 'await page.waitForSelector(dynamic);']) {
    assert.equal(prepare(body).status, 1);
  }
  assert.equal(prepare(ready, '/?token=no').status, 1);
  assert.equal(JSON.parse(run('discover').stdout).status, 'missing');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'bad.json'), '{}');
  assert.equal(prepare(ready).status, 1);
});


test('版面等待只處理相鄰短等待，保留取樣與非捲動操作的原始等待', async () => {
  const { runLayout } = await import('../scripts/lib/layout-waits.mjs');
  const events = [];
  const page = {
    url: () => origin,
    locator: () => ({ scrollIntoViewIfNeeded() {} }),
    waitForSelector: async () => 'handle',
    waitForTimeout: ms => events.push(ms),
    waitForFunction: (_, target) => events.push(target ? target.x : 'layout'),
    evaluate() {},
  };
  const result = await runLayout(page, async p => {
    assert.equal(await p.waitForSelector('.row'), 'handle');
    await p.locator('.row').scrollIntoViewIfNeeded();
    await p.waitForTimeout(800);
    await p.evaluate(()=>{document.querySelector('.list').scrollLeft = 0;});
    await p.waitForTimeout(200);
    await p.evaluate(x=>{document.querySelector('.list').scrollLeft = x;}, 80);
    await p.waitForTimeout(80);
    await p.evaluate(()=>{const l=document.querySelector('.list'); l.scrollLeft = l.scrollWidth;});
    await p.waitForTimeout(300);
    await p.evaluate(()=>{document.querySelector('.list').scrollLeft = 0;});
    await p.waitForTimeout(2000);
    await p.evaluate(() => document.title);
    await p.waitForTimeout(90);
    await p.locator('.row').scrollIntoViewIfNeeded();
    await p.evaluate(() => document.title);
    await p.waitForTimeout(100);
    return 42;
  }, () => events.push('ready'), origin);
  assert.equal(result, 42);
  assert.deepEqual(events, ['ready', 'layout', 0, 80, null, 2000, 90, 100]);
  await assert.rejects(runLayout(page, p => p.waitForSelector('.row'), () => {}, origin + '/wrong'), /頁面不符/);
  page.waitForFunction = async () => { throw Error('timeout'); };
  await assert.rejects(runLayout(page, async p => {
    await p.locator('.row').scrollIntoViewIfNeeded();
    await p.waitForTimeout(100);
  }, () => {}, origin), /timeout/);
});


test('learn 從首次腳本建立登入、搜尋、表單定位，忽略輸入值並跨輪重用', t => {
  const { dir, run } = workspace(t);
  const src = [
    "await page.goto(base+'/login');",
    "await page.getByPlaceholder('帳號').fill(user);",
    "await page.getByPlaceholder('密碼').fill(secret);",
    "await page.getByRole('button',{name:'登入'}).click();",
    "await page.locator('main input[name=filter]').first().fill('private');",
    "await page.getByRole('button',{name:'查詢'}).click();",
    "const row=page.locator('tbody tr');",
    "await panel.locator('textarea[name=note]').fill('private');",
    "await panel.getByRole('button',{name:'儲存'}).click();",
    "page.locator('input[value=private]');",
  ].join('\n');
  writeFileSync(join(dir, 'a.js'), src);
  const a = run('learn','--page','/orders','--input','a.js');
  assert.equal(a.status, 0, a.stderr);
  const result = JSON.parse(a.stdout);
  assert.equal(result.status, 'created');
  const data = readFileSync(join(dir, result.file), 'utf8');
  assert.doesNotMatch(data, /private|secret|base/);
  const p = validateProfile(JSON.parse(data));
  assert.equal(p.login.path, '/login');
  assert.equal(p.locators.search,'main input[name=filter]');
  assert.equal(p.locators.searchButton,'查詢');
  assert.equal(p.locators.submit,'儲存');
  assert.ok(Object.values(p.locators).includes('textarea[name=note]'));
  assert.equal(JSON.parse(run('learn','--page','/orders','--input','missing.js').stdout).status,'matched');
});

test('learn 不猜多組登入或動態路徑，不在錯誤輸出洩漏原始碼', t => {
  const { dir, run } = workspace(t);
  writeFileSync(join(dir, 'a.js'), "await page.goto('/login');\n" +
    "page.locator('#username').fill(privateValue);page.locator('#account').fill(a);" +
    "page.locator('#password').fill(b);page.getByRole('button',{name:'Login'}).click();");
  for (const path of ['/items','/items/123','/items?token=x']) {
    const a = run('learn','--page',path,'--ready','#main','--input','a.js');
    assert.equal(a.status, 1);
    assert.doesNotMatch(a.stdout + a.stderr, /privateValue/);
  }
  assert.equal(JSON.parse(run('discover').stdout).status, 'missing');
});


test('首次辨識原生登入與自訂選單，不執行腳本或記錄填入資料', async () => {
  const { learnProfile } = await import('../scripts/lib/learn-ui.mjs');
  const code = [
    "throw Error('不得執行');",
    "await page.goto('/signin');",
    "await page.locator('input[name=account]').fill('private');",
    "await page.locator('input[type=password]').fill('private');",
    "await page.getByRole('button',{name:'Sign in'}).click();",
    "const nav = name => page.locator('a').filter({hasText:name}).click();",
    "await nav('Orders');",
    "await panel.locator('select[name=area]').selectOption({label:'private'});",
  ].join('\n');
  const p = learnProfile(code, '/');
  assert.equal(p.page.ready, 'a:has-text("Orders")');
  assert.equal(p.locators.field_area, 'select[name=area]');
  assert.equal(p.login.usernameSelector, 'input[name=account]');
  assert.doesNotMatch(JSON.stringify(p), /private/);
  assert.throws(() => learnProfile(code + "\nawait nav('Second');", '/'));
  assert.throws(() => learnProfile(code.replace('/signin','//signin'), '/'));
});

test('原生表單觀測排除跨來源、非本輪請求、重複查詢及先前寫入，結束時解除監聽', async () => {
  const { createUiObserver } = await import('../scripts/ui-observer.mjs');
  const { EventEmitter } = await import('node:events');
  const page = Object.assign(new EventEmitter(), {
    mainFrame: () => page, url: () => origin + '/orders',
    evaluate: async (_, {stage}) => stage === 'search' ? { input: '#query' } : { saved: '#saved' },
    locator: () => ({ isVisible: async () => true }),
  });
  assert.throws(() => createUiObserver(page, { origin: 'http://example.com', id: '42' }));
  const ob = createUiObserver(page, { origin, id: '42' });
  const req = { method: () => 'GET', frame: () => page, resourceType: () => 'xhr' };
  const response = url => ({ ok: () => true, url: () => url, request: () => req });
  await assert.rejects(ob.search(response(origin + '/search?id=42')), /回應不符/);
  page.emit('request',req);
  await assert.rejects(ob.search(response('https://example.com/search?id=42')), /回應不符/);
  await assert.rejects(ob.search(response(origin + '/search?id=42&id=42')), /不唯一/);
  await ob.search(response(origin + '/search?id=42'));
  await ob.editor();
  req.method = () => 'PUT';
  await assert.rejects(ob.saved(response(origin + '/items/42')), /未確認/);
  page.emit('request',req);
  await assert.rejects(ob.saved(response(origin + '/items/43')), /未確認/);
  await assert.rejects(ob.saved(response(origin + '/items/42?key=private')), /未確認/);
  await ob.saved(response(origin + '/items/42'));
  assert.equal(ob.profile().form.path, '/items/{id}');
  ob.dispose();
  assert.equal(page.listenerCount('request'), 0);
});
