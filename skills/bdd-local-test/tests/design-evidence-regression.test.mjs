import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { captureEvidence } from '../scripts/lib/evidence-screenshot.mjs';
import { digest, publishImages } from '../scripts/lib/design-protection.mjs';
import { properties } from '../scripts/lib/design-region.mjs';
import { specFingerprint } from '../scripts/lib/design-diff.mjs';
import { maskLocator, maskNode } from './evidence-mask-fixture.mjs';

/** 各案例使用獨立目錄，避免借用其他案例的截圖或驗收結果。 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bdd-local-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** 執行實際產生的單次命令，並檢查發布、失敗清理與截圖次數。 */
async function checkCapture(t, page, selectors, mode, shots, allowed, expectedShots = 1, failure = /mask|遮罩/i) {
  const root = fixture(t);
  const output = join(root, '.bdd/run/evidence');
  mkdirSync(output, { recursive: true });
  writeFileSync(join(root, '.bdd/config.json'), JSON.stringify({ mask: { selectors } }));
  const session = { run: (_, code) => runInNewContext('(' + code + ')')(page) };
  const guard = mode === 'clip' ? { url: page.url(), visible: 'h1', absent: '.member', verifyHost() {} } : undefined;
  const task = captureEvidence(session, root, {
    filename: '.bdd/run/evidence/shot.png', staticClip: mode === 'clip', fullPage: mode === 'full',
    target: ['clip', 'element'].includes(mode) ? '.area' : undefined,
  }, guard);
  if (allowed) await task;
  else await assert.rejects(task, failure);
  assert.equal(shots(), expectedShots);
  assert.deepEqual(readdirSync(output), allowed ? ['shot.png'] : []);
  assert.deepEqual(readdirSync(join(root, '.bdd')).sort(), ['config.json', 'run']);
}

// 每個字母代表一個獨立節點。所有節點的尺寸和位置都相同，排除僅比較外框的誤判。
for (const [name, before, after, mode, allowed] of [
  ['互斥選擇器穩定可見', ['', 'a'], ['', 'a'], 'page', true],
  ['多筆與去重後數量穩定', ['ab', 'c'], ['ab', 'c'], 'clip', true],
  ['兩項重疊命中同節點', ['ab', 'b'], ['ab', 'b'], 'element', true],
  ['無可見遮罩', ['', ''], ['', ''], 'page', false],
  ['全部消失', ['a', 'b'], ['', ''], 'page', false],
  ['僅部分消失', ['a', 'b'], ['a', ''], 'page', false],
  ['新增命中', ['a', ''], ['a', 'b'], 'element', false],
  ['同一遮罩多筆減少', ['ab', ''], ['a', ''], 'element', false],
  ['總數相同但命中互換', ['', 'a'], ['a', ''], 'clip', false],
  ['複雜選擇器總數相同但筆數不同', ['a', 'bc'], ['ab', 'c'], 'complex', false],
  ['同一位置被新節點替換', ['a', ''], ['b', ''], 'page', false],
  ['多筆只換掉末筆', ['ab', 'c'], ['ad', 'c'], 'element', false],
  ['靜態裁切同數替換', ['a', 'b'], ['a', 'c'], 'clip', false],
  ['整頁同一批節點重排', ['ab', ''], ['ba', ''], 'full', false],
  ['聯集穩定但兩項各自換人', ['a', 'b'], ['b', 'a'], 'page', false],
  ['重疊選擇器同數更換成員', ['ab', 'b'], ['ab', 'a'], 'complex', false],
]) {
  test('一般取證遮罩：' + name, async t => {
    const selectors = ['.person', mode === 'complex' ? '[data-private]' : '.account'];
    const handles = new Map();
    const identities = new Map(['a', 'b', 'c', 'd'].map(id => [id, maskNode()]));
    let shots = 0;
    /** 依截圖階段查詢各選擇器。聯集保留固定文件順序且去除重複命中。 */
    function locator(names) {
      const nodes = () => {
        const ids = names.map(name => (shots ? after : before)[selectors.indexOf(name)]).join('');
        const matches = names.length === 1 ? [...ids] : [...new Set(ids)].sort();
        return matches.map(id => identities.get(id));
      };
      return { names, ...maskLocator({ nodes, handles }) };
    }
    /** 真正寫入暫存圖，若遮罩狀態改變則不得發布或再拍。 */
    function save(options) {
      assert.equal(!!options.clip, mode === 'clip');
      assert.equal(!!options.fullPage, mode === 'full');
      assert.deepEqual(Array.from(options.mask).flatMap(m => m.names), selectors);
      shots++;
      writeFileSync(options.path, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
    }
    const page = {
      url: () => 'http://localhost/', context: () => ({ pages: () => [page] }),
      viewportSize: () => ({ width: 200, height: 100 }), screenshot: save,
      locator(selector) {
        if (selector === 'css=h1') return { isVisible: () => true };
        if (selector === 'css=.member') return { count: () => 0 };
        if (selector === 'css=.area') return {
          scrollIntoViewIfNeeded() {},
          screenshot: save,
          elementHandle: () => ({ evaluate: () => ({ x: 0, y: 0, width: 80, height: 40 }), dispose() {} }),
        };
        return locator(selector.slice(4).split(', '));
      },
    };
    await checkCapture(t, page, [...selectors, ' .person '], mode, () => shots, allowed, Number(before.some(Boolean)));
    assert.equal(handles.size, 0);
  });
}

for (const [fault, expectedShots] of [
  ['僅可計數', 0], ['初查前替換', 0], ['節點已脫離', 0], ['無效邊界', 0],
  ['截圖失敗', 1], ['遮罩移動', 1], ['遮罩縮小', 1], ['複查中斷', 1],
]) {
  test('一般取證遮罩拒絕發布並釋放參照：' + fault, async t => {
    const handles = new Map();
    const box = { x: 0, y: 20, width: 40, height: 12 };
    const node = maskNode(box);
    let shots = 0;
    if (fault === '節點已脫離') node.isConnected = false;
    if (fault === '無效邊界') box.x = NaN;
    const mask = maskLocator({
      handles,
      nodes: () => {
        if (fault === '複查中斷' && shots) throw Error('遮罩定位失敗');
        if (fault === '初查前替換' && handles.size) return [maskNode(box)];
        return [node];
      },
    });
    if (fault === '僅可計數') {
      delete mask.elementHandles;
      delete mask.evaluateAll;
    }
    const page = {
      locator: () => mask,
      screenshot(options) {
        shots++;
        writeFileSync(options.path, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
        if (fault === '截圖失敗') throw Error('遮罩截圖失敗');
        if (fault === '遮罩移動') box.x += 0.5;
        if (fault === '遮罩縮小') box.height--;
      },
    };
    await checkCapture(t, page, ['.person'], 'page', () => shots, false, expectedShots);
    assert.equal(handles.size, 0);
  });
}

test('捲動定位矩陣：遮罩', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
  const { chromium } = await import(process.env.BDD_STYLE_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());

  for (const [name, kind, fault = '', mode = 'element'] of [
    ['超高目標', 'tall'], ['超寬目標', 'wide'], ['雙軸超出', 'large'],
    ['超高目標真位移', 'tall', 'move'], ['超寬目標真替換', 'wide', 'swap'],
    ['固定頁首', 'fixed'], ['黏附頁首', 'sticky'], ['內層捲動', 'inner'],
    ['多層捲動', 'nested'], ['固定與一般並存', 'both'], ['水平固定', 'horizontal'],
    ['固定頁首與裁切回退', 'fixed', '', 'clip'], ['無須捲動', 'first'],
    ['固定頁首真位移', 'fixed', 'move'], ['黏附頁首真位移', 'sticky', 'move'],
    ['內層真位移', 'inner', 'move'], ['多層真替換', 'nested', 'swap'],
    ['一般元素截圖後再捲動', 'flow', 'again'], ['定位失敗', 'fixed', 'error'],
    ['定位逾時', 'fixed', 'timeout'],
    ['定位時替換節點', 'inner', 'replace'], ['定位時守衛失效', 'fixed', 'guard', 'clip'],
  ]) {
    await t.test('遮罩捲動：' + name, async t => {
      const page = await browser.newPage({ viewport: { width: 420, height: 240 } });
      t.after(() => page.close());
      const inner = ['inner', 'nested'].includes(kind);
      const position = inner || kind === 'flow' ? 'static' : kind === 'sticky' ? 'sticky' : 'fixed';
      const offset = kind === 'first' ? '' : ['horizontal', 'wide'].includes(kind) ? 'margin-left:850px' : 'margin-top:650px';
      const width = ['wide', 'large'].includes(kind) ? 890 : 160;
      const height = ['tall', 'large'].includes(kind) ? 530 : 80;
      const person = '<div class="person"></div>';
      const area = '<main class="area">' + (inner || kind === 'flow' || kind === 'both' ? person : '') + '</main>';
      const body = '<!doctype html><style>body,h1{margin:0}h1{height:24px}' +
        'section{height:180px;overflow:auto}main{width:' + width + 'px;height:' + height + 'px;' + offset + '}' +
        '.person{width:32px;height:16px;background:red}body>.person{top:0;left:0;position:' + position + '}</style>' +
        (inner || kind === 'flow' ? '' : person) + '<h1>範例</h1>' +
        (kind === 'nested' ? '<section><div style="height:500px"></div><section>' + area + '</section></section>'
          : inner ? '<section>' + area + '</section>' : area);
      await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body }));
      await page.goto('http://127.0.0.1/mask');
      const target = page.locator('.area');
      let shots = 0;
      /** 變動都在定位或唯一一次實際截圖的明確邊界觸發。 */
      async function change(action) {
        await page.evaluate(action => {
          const node = document.querySelector('.person');
          if (action === 'move') node.style.transform = 'translateX(0.5px)';
          if (action === 'swap' || action === 'replace') node.replaceWith(node.cloneNode(true));
          if (action === 'again') window.scrollTo(0, 0);
          if (action === 'guard') document.body.className = 'member';
        }, action);
      }
      const observed = {
        url: () => page.url(), context: () => page.context(), viewportSize: () => page.viewportSize(),
        locator: selector => selector === 'css=.area' ? {
          elementHandle: options => target.elementHandle(options),
          async scrollIntoViewIfNeeded(options) {
            if (fault === 'error') throw Error('定位失敗');
            if (fault === 'timeout') throw Object.assign(Error('私密目標'), { name: 'TimeoutError' });
            await target.scrollIntoViewIfNeeded(options);
            if (['replace', 'guard'].includes(fault)) await change(fault);
          },
          async screenshot(options) {
            shots++;
            await target.screenshot(options);
            if (fault) await change(fault);
          },
        } : page.locator(selector),
      };
      const early = ['error', 'timeout', 'replace', 'guard'].includes(fault);
      const reason = { guard: /取證目標/, error: /遮罩取證目標定位失敗/, timeout: /遮罩取證目標定位逾時/ };
      await checkCapture(t, observed, ['.person'], mode, () => shots, !fault, early ? 0 : 1,
        reason[fault]);
      if (!fault && kind !== 'first') assert.ok(await page.evaluate(() =>
        window.scrollX > 0 || window.scrollY > 0 || document.querySelector('section')?.scrollTop > 0));
    });
  }

});

test('一般取證遮罩在真實頁面核對節點與範圍', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
  const { chromium } = await import(process.env.BDD_STYLE_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());

  /** 替換為外觀與屬性完全相同的節點，不能靠顯示文字或外框識別。 */
  function cloneFirst() {
    const first = document.querySelector('#first');
    first.replaceWith(first.cloneNode(true));
  }
  /** 同一節點從群組第一項切換到第二項，聯集、順序和外框都不變。 */
  function changeClass() {
    document.querySelector('#first').classList.replace('person', 'account');
  }

  const grouped = ':is(.person, .absent)[data-pair="a, b"], .account';
  for (const [name, selectors, mode, change, allowed] of [
    ['同數同位置複製節點', ['.person'], 'page', cloneFirst, false],
    ['多筆遮罩只換掉其中一筆', ['.slot'], 'element', cloneFirst, false],
    ['裁切範圍穩定仍需核對遮罩', ['.person', '.missing'], 'clip', cloneFirst, false],
    ['同一批節點只改文件順序', ['.slot'], 'full',
      () => document.querySelector('.area').append(document.querySelector('#first')), false],
    ['同節點移動半個像素', ['.person'], 'page',
      () => { document.querySelector('#first').style.transform = 'translateX(0.5px)'; }, false],
    ['元素截圖同節點改變寬度', ['.person'], 'element',
      () => { document.querySelector('#first').style.width = '28px'; }, false],
    ['逗號群組同節點換類別', ['.person,.account'], 'page', changeClass, false],
    ['含偽類及屬性逗號的群組換類別', [grouped], 'clip', changeClass, false],
    ['群組兩項各自換人但兩項數量都不變', ['.person, .backup'], 'page', () => {
      document.querySelector('#first').classList.replace('person', 'backup');
      document.querySelector('#second').classList.replace('backup', 'person');
    }, false],
    ['群組內偽類及屬性逗號原樣匹配', [grouped], 'clip', null, true],
    ['跳脫逗號不是群組分隔符', ['.tag\\,email, .missing'], 'page', null, true],
    ['穩定多筆與互斥項共存', ['.missing', '.slot', '.person'], 'full', null, true],
    ['元素定位後視窗座標穩定', ['.person'], 'scroll', null, true],
    ['僅替換隱藏節點', ['.person'], 'page', () => {
      const hidden = document.querySelector('#hidden');
      hidden.replaceWith(hidden.cloneNode(true));
    }, true],
  ]) {
    await t.test(name, async t => {
      const page = await browser.newPage({ viewport: { width: 420, height: 240 } });
      t.after(() => page.close());
      const body = '<!doctype html><style>body,h1{margin:0}h1{height:32px}' +
        '.area{position:relative;width:180px;height:100px;margin-top:' + (mode === 'scroll' ? 600 : 0) + 'px}' +
        '.slot{position:absolute;left:4px;top:8px;width:32px;height:16px;background:red}' +
        '#second{top:40px}</style><h1>範例</h1><main class="area">' +
        '<div id="first" class="slot person tag,email" data-pair="a, b"></div>' +
        '<div id="second" class="slot backup"></div><div id="hidden" class="person" hidden></div></main>';
      await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body }));
      await page.goto('http://127.0.0.1/mask');
      const area = page.locator('css=.area');
      const shots = [];
      /** 在真正寫完暫存截圖後、產生命令回頭複查前，確定性地變動 DOM。 */
      async function save(source, options) {
        shots.push(source === area ? 'element' : options.clip ? 'clip' : options.fullPage ? 'full' : 'page');
        assert.equal(options.maskColor, '#000000');
        assert.ok(options.mask.length);
        await source.screenshot(options);
        if (change) await page.evaluate(change);
      }
      const observed = {
        url: () => page.url(), context: () => page.context(), viewportSize: () => page.viewportSize(),
        screenshot: options => save(page, options),
        locator: selector => selector === 'css=.area' ? {
          scrollIntoViewIfNeeded: options => area.scrollIntoViewIfNeeded(options),
          elementHandle: options => area.elementHandle(options),
          screenshot: options => save(area, options),
        } : page.locator(selector),
      };
      const path = mode === 'scroll' ? 'element' : mode;
      await checkCapture(t, observed, selectors, path, () => shots.length, allowed);
      assert.deepEqual(shots, [path]);
      if (mode === 'scroll') assert.ok(await page.evaluate(() => window.scrollY > 0));
    });
  }
});

/** 從 CLI 呼叫實際檢查器，避免只驗證內部函式。 */
function verify(args, env = process.env) {
  const cli = fileURLToPath(new URL('../scripts/design-check.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });
  assert.equal(result.stderr, '');
  return { code: result.status, output: result.stdout, report: JSON.parse(result.stdout) };
}

for (const file of ['docs/bdd/old/view.feature', 'docs/bdd/old/MODULE.md', '.bdd/old/view.feature',
  '.bdd/modules/demo/MODULE.md', '.bdd/modules/demo/view.feature']) {
  test('非 UTF-8 文件拒絕核准並提供安全診斷：' + file, t => {
    const root = fixture(t);
    mkdirSync(join(root, file, '..'), { recursive: true });
    if (file.endsWith('demo/view.feature')) {
      writeFileSync(join(root, '.bdd/modules/demo/MODULE.md'), '---\nprefix: AA\npaths: src/**\n---');
    }
    writeFileSync(join(root, file), Buffer.concat([Buffer.from('---\nprefix: AA\n內文不可輸出'), Buffer.of(255)]));
    const result = verify([root]);
    assert.equal(result.code, 2);
    assert.equal(result.report.status, 'INCOMPLETE');
    assert.match(result.report.issues[0].message, /UTF-8/);
    assert.ok(!result.output.includes('內文不可輸出'));
    assert.ok(!result.output.includes('bdd-local-evidence-'));
  });
}

test('一般規格缺檔不可誤診為編碼異常', t => {
  const root = fixture(t);
  const result = verify([root, join(root, 'missing.json')]);
  assert.equal(result.code, 2);
  assert.doesNotMatch(result.report.issues[0].message, /UTF-8/);
});

test('設計圖證據只記固定側別檔名及摘要，不能透露工作目錄', t => {
  const root = fixture(t);
  const row = { prototype: {}, implementation: {} };
  const images = { prototype: Buffer.of(1), implementation: Buffer.of(2) };
  publishImages(root, 2, row, images);
  for (const side of ['prototype', 'implementation']) {
    assert.equal(row[side].screenshot, '2-' + side + '.png');
    assert.equal(row[side].screenshotHash, digest(images[side]));
  }
});

test('複驗依規格 ID、側別和可信目錄辨識截圖，不採信報告指定的路徑或順序', async t => {
  const root = fixture(t);
  const folder = join(root, 'shots');
  const dir = join(root, '.bdd/modules/demo');
  mkdirSync(dir, { recursive: true });
  mkdirSync(folder);
  writeFileSync(join(dir, 'MODULE.md'), '---\nprefix: AA\npaths: src/**\n---');
  const ids = ['UI-01', 'UI-02'];
  writeFileSync(join(dir, 'test.feature'), ids.map(id =>
    '# 依據 ' + id + '\n@AA-' + id.slice(3) + ' @UI流程 @UI @樣式驗證 @#11\n場景：頁面\n那麼 字級為 16px').join('\n'));
  const env = { ...process.env, BDD_IMPLEMENTATION_VERSION: 'build' };
  const target = { region: 'main', ready: 'h2' };
  const viewport = { width: 800, height: 600 };
  const specs = ids.map(id => ({ id, version: '1', source: '原稿', state: '初始', screen: id,
    prototype: target, implementation: target, viewport }));
  const element = { role: 'heading', text: '標題', locator: 'h2', level: 2, control: '', excluded: false,
    order: 0, depth: 0, box: { x: 1, y: 1, width: 40, height: 20 },
    style: Object.fromEntries(properties.map(key => [key, '16px'])) };
  const results = specs.map(item => ({ ...item, fingerprint: specFingerprint(item),
    implementationVersion: 'build', status: 'PASS', differences: [] }));
  for (const side of ['prototype', 'implementation']) {
    const page = join(root, side + '.html');
    writeFileSync(page, '<main>頁面</main>');
    const url = pathToFileURL(page).href;
    env['BDD_' + side.toUpperCase()] = url;
    for (const [index, row] of results.entries()) {
      delete env['BDD_' + side.toUpperCase() + '_' + row.id.replace('-', '_')];
      const name = index + '-' + side + '.png';
      writeFileSync(join(folder, name), name);
      row[side] = { region: 'main', viewport, visualHash: digest('pixels'), elements: [element],
        entrySource: 'default', entryHash: digest(url), sourceHash: digest('<main>頁面</main>'),
        screenshot: name, screenshotHash: digest(name) };
    }
  }
  const config = join(root, 'spec.json'), evidence = join(root, 'report.json');
  writeFileSync(config, JSON.stringify({ specs }));
  /** 每個突變都從相同的兩筆完整證據開始。 */
  function run(mutate) {
    const copy = structuredClone(results);
    mutate(copy);
    writeFileSync(evidence, JSON.stringify({ results: copy }));
    return verify([root, config, evidence, folder], env).code;
  }
  const name = results[0].prototype.screenshot;
  assert.equal(run(() => {}), 0);
  assert.equal(run(rows => { rows[0].prototype.screenshot = join(folder, name); }), 0);
  for (const path of ['../' + name, 'nested/' + name, '..\\' + name, join(root, name), '0-implementation.png', '1-prototype.png']) {
    await t.test('拒絕僅檔尾相符或側別、編號不符的路徑 ' + path.replace(root, '外部目錄'), () => {
      assert.equal(run(rows => { rows[0].prototype.screenshot = path; }), 1);
    });
  }
  await t.test('量測順序可調整但每張圖仍綁原規格', () => assert.equal(run(rows => rows.reverse()), 0));
  await t.test('重排後不能把另一規格的圖與摘要一起挪用', () => {
    assert.equal(run(rows => {
      rows.reverse();
      for (const [i, row] of rows.entries()) {
        row.prototype = results[i].prototype;
        row.implementation = results[i].implementation;
      }
    }), 1);
  });
});
