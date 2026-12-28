import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compareDesign } from '../scripts/lib/design-diff.mjs';

const target = { region: 'main', ready: 'h2', masks: ['.private'] };
const spec = { id: 'UI-01', source: 'design.html', version: '1', screen: '清單', state: '正常',
  viewport: { width: 800, height: 600 }, prototype: target, implementation: target };

test('規格各欄不回顯片段', async () => {
  const report = await compareDesign(null, [{ ...spec, state: 'page.html#hidden' }], {});
  assert.equal(report.status, 'INCOMPLETE');
  assert.ok(!JSON.stringify(report).includes('hidden'));
});

test('比對狀態與證據保護', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
  const { chromium } = await import(process.env.BDD_STYLE_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-lcd-text'] });
  const root = mkdtempSync(join(tmpdir(), 'bdd-safe-'));
  t.after(async () => { await browser.close(); rmSync(root, { recursive: true, force: true }); });

  /** 建立只含合成文字的本機頁。 */
  function fixture(name, content) {
    const path = join(root, name + '.html');
    writeFileSync(path, '<!doctype html><meta charset="utf-8"><main><h2>清單</h2><span class="private">機密範例</span>' + content + '</main>');
    return pathToFileURL(path).href;
  }

  /** 每個規格分別比對，使用同一份合成樣本。 */
  function run(a, b, changes = {}, output) {
    return compareDesign(browser, [{ ...spec, ...changes }], {
      prototype: fixture('design', a), implementation: fixture('actual', b),
    }, output);
  }

  await t.test('勾選、停用、展開及選取狀態不同不可通過', async () => {
    for (const [a, b] of [['<input type=checkbox>', '<input type=checkbox checked>'],
      ['<input type=radio>', '<input type=radio checked>'],
      ['<button aria-expanded="false">A</button>', '<button aria-expanded="true">A</button>'],
      ['<button>A</button>', '<button disabled>A</button>'],
      ['<select><option>A</option><option>A</option></select>', '<select><option>A</option><option selected>A</option></select>']]) {
      assert.equal((await run(a, b)).status, 'FAIL', a);
    }
  });
  await t.test('同尺寸圖示換色可辨識', async () => {
    const icon = '<svg width="20" height="20"><rect width="20" height="20" fill="red"/></svg>';
    assert.equal((await run(icon, icon)).status, 'PASS');
    assert.equal((await run(icon, icon.replace('red', 'blue'))).status, 'FAIL');
  });
  await t.test('無法量測的畫面必須列缺測', async () => {
    for (const body of ['<canvas></canvas>', '<video></video>', '<style>h2::after{content:"!"}</style>',
      '<div id="host"></div><script>host.attachShadow({mode:"closed"}).innerHTML="<b>extra</b>"</script>',
      '<div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML="<b>extra</b>"</script>']) {
      assert.equal((await run(body, body)).status, 'INCOMPLETE', body);
    }
  });
  await t.test('影像換色、視窗不符與載入錯誤', async () => {
    const image = '<img alt="圖" width=20 height=20 src="data:image/svg+xml,' +
      encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>') + '">';
    assert.equal((await run(image, image.replace('red', 'blue'))).status, 'FAIL');
    fixture('frame', '');
    const frame = '<iframe src="frame.html" width="560" height="360"></iframe>';
    assert.equal((await run(frame, frame, { prototype: { ...target, frame: 'iframe' } })).status, 'INCOMPLETE');
  });
  await t.test('相對連結、角色與字型不能外洩參數', async () => {
    const marker = 'sample' + String.fromCharCode(63) + 'hidden';
    for (const body of ['<span>' + marker + '</span>', '<span role="' + marker + '">A</span>',
      '<span style="font-family:' + "'" + marker + "'" + '">A</span>']) {
      const report = await run(body, body);
      assert.ok(!JSON.stringify(report).includes('hidden'));
    }
  });
  await t.test('兩側成功後才發布，所有指定遮罩必須命中', async () => {
    const dir = mkdtempSync(join(root, 'shots-'));
    const missing = { ...target, masks: ['.private', '.absent'] };
    for (const [body, implementation] of [['', missing], ['', { ...target, masks: [] }],
      ['<link rel="stylesheet" href="absent.css">', target]]) {
      const report = await run('', body, { implementation }, dir);
      assert.equal(report.status, 'INCOMPLETE');
      assert.deepEqual(readdirSync(dir), []);
    }
    const report = await run('', '', {}, dir);
    assert.equal(report.status, 'PASS');
    assert.ok(!JSON.stringify(report).includes('機密範例'));
    assert.equal(readdirSync(dir).length, 2);
    assert.equal(report.results[0].prototype.screenshot, '0-prototype.png');
    assert.ok(readFileSync(join(dir, report.results[0].prototype.screenshot)).length);
    const changed = mkdtempSync(join(root, 'changed-'));
    const diff = await run('<button>原稿</button>', '<button>改字</button>', {}, changed);
    assert.equal(diff.status, 'FAIL');
    assert.ok(diff.results[0].differences.length);
    for (const item of diff.results[0].differences) {
      assert.equal(item.prototype.screenshot, '0-prototype.png');
      assert.equal(item.implementation.screenshot, '0-implementation.png');
    }
    assert.ok(!JSON.stringify(diff).includes('bdd-safe-'));
  });
  await t.test('CLI 綁定本輪版本且不暴露原始輸入值', async () => {
    const manifest = join(root, 'spec.json');
    writeFileSync(manifest, JSON.stringify({ specs: [spec] }));
    const cli = fileURLToPath(new URL('../scripts/design-compare.mjs', import.meta.url));
    const entry = join(dirname(fileURLToPath(process.env.BDD_STYLE_PLAYWRIGHT)), 'index.mjs');
    const env = { ...process.env, BDD_IMPLEMENTATION_VERSION: 'test-build',
      BDD_PROTOTYPE: fixture('p', '<input value="私密">'), BDD_IMPLEMENTATION: fixture('i', '<input value="私密">') };
    const result = spawnSync(process.execPath, [cli, manifest, join(root, 'cli'), entry], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr || result.stdout.slice(0, 160));
    const row = JSON.parse(result.stdout).results[0];
    assert.equal(row.implementationVersion, 'test-build');
    assert.ok(!result.stdout.includes('私密'));
    assert.match(row.prototype.screenshotHash, /^[a-f0-9]{64}$/);
    const module = join(root, '.bdd/modules/demo');
    mkdirSync(module, { recursive: true });
    writeFileSync(join(module, 'MODULE.md'), '---\nprefix: AA\npaths: src/**\n---');
    writeFileSync(join(module, 'view.feature'), '# 依據 UI-01\n@AA-01 @UI流程 @UI @樣式驗證 @#11\n場景：清單\n那麼 標題字級為 24px');
    const evidence = join(root, 'cli.json');
    writeFileSync(evidence, result.stdout);
    /** 重跑證據檢查，不從報告讀取入口或版號作為預期。 */
    const verify = overrides => spawnSync(process.execPath,
      [join(dirname(cli), 'design-check.mjs'), root, manifest, evidence],
      { encoding: 'utf8', env: { ...env, ...overrides } });
    assert.equal(verify().status, 0);
    assert.notEqual(verify({ BDD_IMPLEMENTATION_VERSION: 'next' }).status, 0);
    assert.notEqual(verify({ BDD_IMPLEMENTATION: env.BDD_PROTOTYPE }).status, 0);
    assert.equal(row.prototype.screenshot, '0-prototype.png');
    assert.equal(row.implementation.screenshot, '0-implementation.png');
    assert.ok(!result.stdout.includes('bdd-safe-'));
    writeFileSync(join(root, 'cli', row.prototype.screenshot), 'changed');
    assert.notEqual(verify().status, 0);
  });
  await t.test('原生進度與列表框、輸入來源、文字裝飾及截斷不可漏測', async () => {
    const missed = [];
    for (const [markup, before, after] of [
      ['<progress max="10" value="2"></progress>', 'value="2"', 'value="8"'],
      ['<meter max="10" value="2"></meter>', 'value="2"', 'value="8"'],
      ['<select size="2"><option>甲</option><option>乙</option></select>', '乙', '丙'],
      ['<input placeholder="名稱">', 'placeholder', 'value'],
      ['<button>價格<s>100</s></button>', '<s>100</s>', '<span>100</span>'],
      ['<button style="outline:2px solid red">確定</button>', 'red', 'blue'],
      ['<span style="text-transform:none">abc</span>', 'none', 'uppercase'],
      ['<ul style="list-style:disc"><li>A</li></ul>', 'disc', 'square'],
      ['<div style="width:15px;overflow:hidden;white-space:nowrap;text-overflow:clip">ABC</div>', 'clip', 'ellipsis'],
    ]) {
      if ((await run(markup, markup.replace(before, after))).status === 'PASS') missed.push(markup);
    }
    assert.deepEqual(missed, []);
  });
  await t.test('無方框文字、零尺寸 Shadow DOM 及外部覆蓋層不可留下截圖', async () => {
    for (const markup of ['<span style="display:contents">私密</span>', '<div style="height:0">私密</div>',
      '<div id="host" style="display:contents"></div><script>host.attachShadow({mode:"open"}).innerHTML="<b>extra</b>"</script>',
      '</main><aside style="position:fixed;top:25px;left:20px;pointer-events:none">私密</aside>']) {
      const dir = mkdtempSync(join(root, 'unsafe-'));
      assert.equal((await run(markup, markup, {}, dir)).status, 'INCOMPLETE', markup);
      assert.deepEqual(readdirSync(dir), []);
    }
  });
  for (const [name, markup] of [
    ['私密文字溢出', '<div style="width:15px;white-space:nowrap">私密長文字</div>'],
    ['祖先偽元素', '<style>body::after{content:"浮層";position:fixed;top:25px}</style>'],
    ['外部開放式 Shadow DOM', '</main><div id="host"></div><script>host.attachShadow({mode:"open"}).innerHTML="<b style=position:fixed;top:25px>浮層</b>"</script>'],
  ]) {
    await t.test(name + '不發布', async () => {
      const dir = mkdtempSync(join(root, 'unsafe-'));
      assert.equal((await run(markup, markup, {}, dir)).status, 'INCOMPLETE');
      assert.deepEqual(readdirSync(dir), []);
    });
  }
  await t.test('只移動核准的一像素可通過，旁邊像素改變仍攔下', async () => {
    const a = '<div style="position:relative;left:0px;width:40px;height:20px;background:red"></div><div style="height:8px;background:blue"></div>';
    const b = a.replace('left:0px', 'left:1px');
    const rule = { tolerance: { x: 1 } };
    assert.equal((await run(a, b, rule)).status, 'PASS');
    assert.notEqual((await run(a, b)).status, 'PASS');
    assert.notEqual((await run(a, b.replace('background:blue', 'background:blue;box-shadow:inset 0 0 5px black'), rule)).status, 'PASS');
  });
  for (const [name, markup] of [
    ['祖先背景', '<style>body{background:url(data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E)}</style>'],
    ['邊框圖片', '<div style="height:10px;border-image:linear-gradient(red,blue) 1"></div>'],
    ['外部清單標記', '</main><li style="list-style-type:&quot;自訂&quot;">文字</li>'],
    ['圖形外溢', '<svg style="overflow:visible" width="20" height="20"><rect width="40" height="10"/></svg>'],
    ['後代陰影', '<button><span style="filter:drop-shadow(25px 0 red)">私密</span></button>'],
    ['文字反射', '<div style="-webkit-box-reflect:below">私密</div>'],
  ]) {
    await t.test(name + '阻止發布', async () => {
      const dir = mkdtempSync(join(root, 'unsafe-'));
      assert.equal((await run(markup, markup, {}, dir)).status, 'INCOMPLETE');
      assert.deepEqual(readdirSync(dir), []);
    });
  }
  await t.test('排除文字仍驗縮排與字距', async () => {
    const a = '<div id="count" style="text-indent:0px;word-spacing:0px">12 件</div>';
    const exclusions = [{ prototype: '#count', implementation: '#count', reason: '筆數', approval: '核准甲' }];
    for (const attr of ['text-indent', 'word-spacing']) {
      const b = a.replace('12 件', '13 件').replace(attr + ':0px', attr + ':8px');
      assert.notEqual((await run(a, b, { exclusions })).status, 'PASS');
    }
  });
  await t.test('缺少 href 即使外觀相同也失去連結角色', async () => {
    const a = '<a href="x.html" style="color:red;text-decoration:none">查詢</a>';
    assert.notEqual((await run(a, a.replace('href="x.html"', ''))).status, 'PASS');
  });
  await t.test('數值與範圍欄位有各自的隱含角色', async () => {
    const a = '<input type="number"><input type="range">';
    const report = await run(a, a);
    assert.deepEqual(report.results[0].prototype.elements.slice(-2).map(e => e.role), ['spinbutton', 'slider']);
  });
  const photo = '<img style="height:12px;width:8px;overflow:visible;object-fit:cover" src="data:image/svg+xml,' +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"></svg>') + '">';
  for (const [name, markup] of [
    ['內部圖片外溢', photo], ['外部圖片外溢', '</main>' + photo],
    ['擴張裁切', '<svg width="12" height="12" style="overflow:clip;overflow-clip-margin:10px"></svg>'],
    ['首字陰影', '<style>p::first-letter{text-shadow:80px 0 red}</style><p>私密</p>'],
    ['首行陰影', '<style>p::first-line{text-shadow:80px 0 red}</style><p>私密</p>'],
  ]) {
    await t.test(name + '不可發布', async () => {
      const dir = mkdtempSync(join(root, 'unsafe-'));
      assert.equal((await run(markup, markup, {}, dir)).status, 'INCOMPLETE');
      assert.deepEqual(readdirSync(dir), []);
    });
  }
  await t.test('排除文字不得略過祖先裁切或翻轉', async () => {
    const a = '<div><div id="count" style="width:60px;height:20px">12</div></div>';
    const exclusions = [{ prototype: '#count', implementation: '#count', reason: '筆數', approval: '核准甲' }];
    for (const style of ['clip-path:inset(100%)', 'transform:rotate(180deg)']) {
      const b = a.replace('12', '13').replace('<div>', '<div style="' + style + '">');
      assert.notEqual((await run(a, b, { exclusions })).status, 'PASS');
    }
  });
  await t.test('區域外的公開文字及其遮擋皆不得採認', async () => {
    const a = '<p style="position:absolute;top:400px">公開</p>';
    for (const extra of ['<style>p::first-letter{color:red}</style>', '</main><aside style="position:absolute;top:400px">覆蓋</aside>']) {
      const dir = mkdtempSync(join(root, 'unsafe-'));
      assert.equal((await run(a, a + extra, { publicText: ['公開'] }, dir)).status, 'INCOMPLETE');
      assert.deepEqual(readdirSync(dir), []);
    }
  });
  const count = '<div id="count" style="width:60px;height:20px;line-height:20px">12</div>';
  const layer = '<div style="position:absolute;inset:0;pointer-events:none;';
  const behind = '<style>main{background:white}</style><div style="position:relative;width:60px;z-index:0">';
  for (const [name, before, after] of [
    ['負層級', behind + count + '</div>', behind.replace('index:0', 'index:-1') + count + '</div>'],
    ['兄弟遮擋', behind + count + layer + 'background:white;z-index:-1"></div></div>',
      behind + count + layer + 'background:white;z-index:1"></div></div>'],
    ['背景模糊', behind + count + '</div>', behind + count + layer + 'backdrop-filter:blur(6px)"></div></div>'],
  ]) {
    await t.test('動態筆數不可被' + name + '遮住', async () => {
      const exclusions = [{ prototype: '#count', implementation: '#count', reason: '筆數', approval: '核准甲' }];
      assert.notEqual((await run(before, after.replace('12', '13'), { exclusions })).status, 'PASS');
    });
  }
  for (const [name, css] of [
    ['外部外框', '</main><aside style="position:relative;z-index:1;height:20px;outline:20px solid white"></aside>'],
    ['父層首行透明', '<style>.wrap::first-line{color:transparent}</style>'],
    ['父層首字透明', '<style>.wrap::first-letter{color:transparent}</style>'],
    ['父層動線', '<style>.wrap{offset-rotate:180deg}</style>'],
    ['父層遮罩圖片', '<style>.wrap{-webkit-mask-box-image:linear-gradient(transparent,transparent)}</style>'],
  ]) {
    await t.test('排除文字仍核對' + name, async () => {
      const exclusions = [{ prototype: '#count', implementation: '#count', reason: '筆數', approval: '核准甲' }];
      const a = '<div class="wrap"><span id="count">12</span></div>';
      assert.notEqual((await run(a, a.replace('12', '13') + css, { exclusions })).status, 'PASS');
    });
  }
  await t.test('自訂清單標記不可原樣入報告', async () => {
    const markup = '<ul style="list-style-type:&quot;custom=hidden&quot;"><li>A</li></ul>';
    const report = await run(markup, markup);
    assert.ok(!JSON.stringify(report).includes('custom=hidden'));
  });
  await t.test('甲的位移容差不放行乙的未解釋渲染差異', async () => {
    const markup = '<button style="position:relative;left:0px">甲</button><button style="color:red">乙</button>';
    const actual = markup.replace('left:0px', 'left:0.5px').replace('color:red', 'color:red;filter:grayscale(1)');
    assert.notEqual((await run(markup, actual, { tolerance: { x: 1 } })).status, 'PASS');
  });
  await t.test('一般問號與 CSS ID 可用，字型原文不流出', async () => {
    const content = '<span style="font-family: &quot;custom=hidden&quot;">C# 教學?</span>';
    const report = await run(content, content);
    assert.equal(report.status, 'PASS');
    assert.ok(!JSON.stringify(report).includes('hidden'));
  });
});
