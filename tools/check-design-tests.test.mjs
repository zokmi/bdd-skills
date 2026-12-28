import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const command = fileURLToPath(new URL('./check-design-tests.mjs', import.meta.url));

test('發布必經 Windows 的設計測試，沿用固定版 Playwright CLI', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const verify = workflow.split('  verify:')[1].split('  release:')[0];
  assert.match(verify, /@playwright\/cli@0\.1\.25[\s\S]*node tools\/check-design-tests\.mjs "\$RUNNER_TEMP\/bdd-playwright-cli\/node_modules\/@playwright\/cli\/playwright-cli\.js"/);
  assert.doesNotMatch(verify, /continue-on-error: true/);
  assert.match(workflow, /  release:[\s\S]*needs: \[revision, verify, verify-internal-cli\]/);
});

/** 隔離測試目錄及 CLI 套件，模擬 npm 提升安裝和有空白的路徑。 */
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'bdd design '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const tests = join(cwd, 'skills/bdd-local-test/tests');
  const cli = join(cwd, 'node_modules/@playwright/cli/playwright-cli.js');
  const pkg = join(cwd, 'node_modules/playwright');
  const tools = join(cwd, 'tools');
  const manifest = join(tools, 'design-test-manifest.json');
  const required = {
    'design-diff.test.mjs': ['本機 HTML 區域驗收'],
    'design-safety.test.mjs': ['比對狀態與證據保護'],
    'design-coverage.test.mjs': ['覆蓋', '子項'],
    'design-matching.test.mjs': ['首項', '配對'],
  };
  for (const dir of [tools, tests, pkg, join(cwd, 'node_modules/@playwright/cli')]) mkdirSync(dir, { recursive: true });
  writeFileSync(manifest, JSON.stringify(required));
  writeFileSync(cli, '');
  writeFileSync(join(pkg, 'package.json'), '{"name":"playwright","main":"index.mjs"}');
  writeFileSync(join(pkg, 'index.mjs'), 'export const chromium = { launch() {} };');
  /** 寫入一份可由 Node 執行的合成測試。 */
  function suite(name, content) {
    const file = join(tests, 'design-' + name + '.test.mjs');
    writeFileSync(file, "import test from 'node:test';\n" + content);
    return file;
  }
  /** 瀏覽器入口必須從 CLI 套件取得模組。 */
  function browser(name) {
    return "test('" + name + "', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async () => " +
      "(await import(process.env.BDD_STYLE_PLAYWRIGHT)).chromium.launch());";
  }
  suite('diff', browser('本機 HTML 區域驗收'));
  suite('safety', browser('比對狀態與證據保護'));
  const coverage = suite('coverage', "test('覆蓋', async t => t.test('子項', () => {}));");
  suite('matching', "test('首項', () => {}); test('配對', () => {});");
  /** 不沿用呼叫端的測試上下文或本機瀏覽器。 */
  function node(...args) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.BDD_STYLE_PLAYWRIGHT;
    return spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', windowsHide: true });
  }
  /** 以合成套件執行實際發布檢查器。 */
  function run(entry = cli) {
    return node(command, entry);
  }
  return { cwd, cli, pkg, suite, coverage, manifest, required, node, run };
}

test('完整執行含新增檔時可通過，路徑不實時即使旁邊有套件也拒絕', t => {
  const { cwd, cli, suite, run } = fixture(t);
  suite('new', "import { writeFileSync } from 'node:fs'; test('新檔', () => writeFileSync('新增檔案', '已執行'));");
  suite('matching', "test('配對', () => {}); test('新案例', { skip: false, todo: false }, () => {}); test('首項', () => {});");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /新檔/);
  assert.match(result.stdout, /新案例/);
  assert.equal(readFileSync(join(cwd, '新增檔案'), 'utf8'), '已執行');
  assert.equal(run(cli + '.missing').status, 1);
});

for (const flag of ['skip', 'todo']) {
  for (const [mode, options, call] of [
    ['選項', "{ " + flag + ": '' }, ", ''],
    ['執行中呼叫', '', "t." + flag + "('');"],
  ]) {
    test('依 Node 事件及實際執行結果判定空字串 ' + flag + ' ' + mode, t => {
      const { cwd, suite, node, run } = fixture(t);
      const marker = join(cwd, '執行標記');
      const file = suite('new', "import { writeFileSync } from 'node:fs';\n" +
        "test('空字串', " + options + "t => { writeFileSync('執行標記', '已執行'); " + call + " });");
      // 不同 Node 版本對空字串選項的處理可能不同，先獨立取得該版本的原始完成事件。
      writeFileSync(join(cwd, 'observe.mjs'), `
        import { run } from 'node:test';
        for await (const { type, data } of run({ files: [process.argv[2]] })) {
          if ((type === 'test:pass' || type === 'test:fail') && data.name === '空字串') {
            console.log(JSON.stringify({ type, skip: data.skip, todo: data.todo }));
          }
        }`);
      const probe = node('observe.mjs', file);
      assert.equal(probe.status, 0, probe.stderr);
      const event = JSON.parse(probe.stdout);
      const executed = existsSync(marker);
      rmSync(marker, { force: true });
      const result = run();
      assert.equal(existsSync(marker), executed, result.stderr);
      if (event.type === 'test:fail' || event.skip !== undefined || event.todo !== undefined || !executed) {
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, /設計測試/);
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /空字串/);
      }
    });
  }
}

for (const name of ['matching', 'new']) {
  test('拒絕先通過一項後以狀態碼 0 提早結束的' + (name === 'new' ? '新增檔' : '清單檔'), t => {
    const { cwd, suite, run } = fixture(t);
    suite(name, `
      import { appendFileSync } from 'node:fs';
      test('首項', () => appendFileSync('執行順序', '首項'));
      test('配對', () => { appendFileSync('執行順序', '中斷'); process.exit(0); });
      test('後續', () => appendFileSync('執行順序', '後續'));`);
    const result = run();
    assert.equal(readFileSync(join(cwd, '執行順序'), 'utf8'), '首項中斷');
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /設計測試/);
  });
}

test('刪除清單內的整檔後，新增同名案例的其他檔案仍不能補足', t => {
  const { coverage, suite, run } = fixture(t);
  rmSync(coverage);
  suite('new', "test('覆蓋', async t => t.test('子項', () => {}));");
  const result = run();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /design-coverage\.test\.mjs/);
});

for (const [name, replacement] of [
  ['刪除子項', ''],
  ['改名後總數相同', "test('代替', () => {});"],
  ['同檔重複外層名稱', "test('覆蓋', () => {});"],
  ['移動至其他檔案', null],
]) {
  test('依清單拒絕子項缺漏，包含' + name, t => {
    const { suite, run } = fixture(t);
    suite('coverage', "test('覆蓋', () => {});" + (replacement ?? ''));
    if (replacement === null) suite('new', "test('子項', () => {});");
    const result = run();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /子項/);
  });
}

test('同檔清單重名須各自通過，其他名稱不能補足次數', t => {
  const { suite, manifest, required, run } = fixture(t);
  required['design-matching.test.mjs'] = ['配對', '配對'];
  writeFileSync(manifest, JSON.stringify(required));
  const incomplete = run();
  assert.equal(incomplete.status, 1, incomplete.stdout);
  assert.match(incomplete.stderr, /配對/);
  suite('matching', "test('配對', () => {}); test('配對', () => {});");
  const complete = run();
  assert.equal(complete.status, 0, complete.stderr);
});

for (const [name, content] of [
  ['缺檔', null],
  ['非 JSON', '{'],
  ['空清單', '{}'],
  ['陣列根節點', '[]'],
  ['檔名包含路徑', { './design-matching.test.mjs': ['配對'] }],
  ['案例清單非陣列', { 'design-matching.test.mjs': '配對' }],
  ['空案例清單', { 'design-matching.test.mjs': [] }],
  ['空白名稱', { 'design-matching.test.mjs': ['  '] }],
  ['非字串名稱', { 'design-matching.test.mjs': [1] }],
]) {
  test('拒絕設計測試清單' + name, t => {
    const { manifest, required, run } = fixture(t);
    if (content === null) rmSync(manifest);
    else writeFileSync(manifest, typeof content === 'string' ? content : JSON.stringify({ ...required, ...content }));
    const result = run();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /設計測試/);
  });
}

for (const [name, source] of [
  ['子項略過', "test('外層', async t => t.test('內層', { skip: true }, () => {}));"],
  ['待辦', "test.todo('待補');"],
  ['新檔失敗', "test('失敗', () => { throw Error(); });"],
  ['組合邊界：執行中斷', "test('中斷', () => process.exit(2));"],
  ['空檔', ''],
]) {
  test('發布設計測試拒絕' + name, t => {
    const { suite, run } = fixture(t);
    suite('new', source);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /設計測試/);
  });
}

test('即使同檔其他案例通過，缺少 Chrome 入口仍拒絕', t => {
  const { suite, run } = fixture(t);
  suite('diff', "test('其他案例', () => {});");
  const result = run();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /本機 HTML 區域驗收/);
});

test('同名子項不能代替最外層的 Chrome 入口', t => {
  const { suite, run } = fixture(t);
  suite('diff', "test('外層', async t => t.test('本機 HTML 區域驗收', () => {}));");
  const result = run();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /本機 HTML 區域驗收/);
});

test('Chrome 啟動失敗不可放行', t => {
  const { pkg, run } = fixture(t);
  writeFileSync(join(pkg, 'index.mjs'), 'export const chromium = { launch() { throw Error(); } };');
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /設計測試/);
});
