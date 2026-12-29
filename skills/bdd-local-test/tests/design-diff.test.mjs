import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const side = { region: 'main', ready: 'main.done' };
const spec = { id: 'UI-01', source: '原稿', publicText: ['清單', '可選條件'], version: '1', screen: '獨立頁', state: '全部',
  viewport: { width: 800, height: 600 }, prototype: side, implementation: side };
const title = '<h2>清單</h2><p>可選條件</p>';
const controls = '<button>全部</button><button>有效</button>';
const html = '<!doctype html><meta charset=utf-8><style>section{display:flex;gap:8px}button{font-size:16px;border:1px solid red}</style>' +
  '<main class="done">' + title + '<section>' + controls + '</section><span>12</span></main>';

/** 解碼已發布的合成測資截圖，確認整個遮罩為不透明黑色。 */
async function assertBlackMask(viewer, output, data, box) {
  const png = readFileSync(join(output, data.screenshot), 'base64');
  const black = await viewer.evaluate(async ({ png, box }) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + png;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const x = Math.ceil(box.x), y = Math.ceil(box.y);
    const w = Math.floor(box.x + box.width) - x, h = Math.floor(box.y + box.height) - y;
    return w > 0 && h > 0 && ctx.getImageData(x, y, w, h).data.every((v, i) => v === (i % 4 === 3 ? 255 : 0));
  }, { png, box });
  assert.ok(black);
}

/** 每組共用本機 HTML 產生器，瀏覽器與暫存目錄在該組結束時釋放。 */
async function htmlFixture(t) {
  const { chromium } = await import(process.env.BDD_STYLE_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-lcd-text'] });
  const root = mkdtempSync(join(tmpdir(), 'design-'));
  t.after(async () => { await browser.close(); rmSync(root, { recursive: true, force: true }); });
  /** 本輪暫存不含存取參數的 HTML。 */
  function fixture(name, body) {
    const file = join(root, name + '.html');
    writeFileSync(file, body);
    return pathToFileURL(file).href;
  }
  return { browser, fixture, root };
}

test('捲動定位矩陣：區域', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
  const { browser, fixture } = await htmlFixture(t);
  const { captureRegion } = await import('../scripts/lib/design-region.mjs');
  const label = '<div class="mark">清單</div>';
  const spacer = '<div style="height:780px"></div>';
  const region = '<main>' + label + '</main>';
  const tall = '<main>' + label + spacer + '<div>可選條件</div></main>';
  const scroller = '<section>' + spacer + region + '</section>';
  const card = '<article>' + scroller + '</article>';
  const inner = 'section{height:160px;overflow:auto}';
  const fractional = 'article{overflow:hidden;width:180.375px}main{width:100%;height:32.375px}';
  for (const [name, rules, markup, allowed] of [
    ['文件末端小數行高', '.mark{line-height:32.375px}', spacer + region, true],
    ['文件末端小數進位', '.mark{line-height:32.625px}', spacer + region, true],
    ['長區域末端小數行高', '.mark{line-height:32.375px}', tall, true],
    ['水平文件末端小數寬度', 'main{margin-left:960px;width:180.375px}', region, true],
    ['超寬區域末端小數寬度', 'main{width:960.375px}', region, true],
    ['雙軸文件末端小數', 'main{margin-left:960px;width:180.375px}.mark{line-height:32.375px}', spacer + region, true],
    ['小數鎖定不可超出', 'body{overflow:hidden}main{margin-top:568px}.mark{line-height:32.375px}', region, false],
    ['固定定位小數越界', 'main{position:fixed;top:568px}.mark{line-height:32.375px}', spacer + region, false],
    ['固定定位越界一像素', 'main{position:fixed;top:569px}', spacer + region, false],
    ['固定定位水平越界一像素', 'main{position:fixed;left:621px}', region, false],
    ['鎖定文件末端越界一像素', 'html{overflow:hidden}main{margin-top:569px}', region, false],
    ['根繪製包含裁切', 'html{contain:paint;height:200px}', spacer + region, false],
    ['根繪製包含可見', 'html{contain:paint;height:200px}', region, true],
    ['鎖定主體只設捲動狀態容器', 'body{container-type:scroll-state;overflow:hidden}', spacer + region, false],
    ['可捲視窗負座標', 'main{margin-left:-10px}', region, false],
    ['可捲視窗上緣越界', 'main{position:relative;top:-8px}', region, false],
    ['視窗外固定目標', 'main{position:fixed;top:810px}', region, false],
    ['固定目標可見', 'main{position:fixed;top:20px}', region, true],
    ['繪製包含裁切', 'section{height:160px;contain:paint}', scroller, false],
    ['繪製包含可見', 'section{height:160px;contain:paint}', '<section>' + region + '</section>', true],
    ['內層部分伸出鎖定視窗仍可捲入', 'body{overflow:hidden}section{height:600px;overflow:auto}',
      '<div style="height:100px"></div><section><div style="height:540px"></div>' + region + spacer + '</section>', true],
    ['內層部分伸出且已無捲動空間', 'body{overflow:hidden}section{height:600px;overflow:auto}',
      '<div style="height:100px"></div><section><div style="height:540px"></div>' + region + '</section>', false],
    ['反向捲動至開頭', inner, '<section>' + region + spacer +
      '</section><script>document.querySelector("section").scrollTop=600</script>', true],
    ['怪異模式鎖定主體', 'html{overflow:auto}body{height:120px;overflow:hidden}', spacer + region, false],
    ['鎖定主體首屏', 'body{overflow:hidden}', region, true],
    ['鎖定主體垂直', 'body{overflow:hidden}', spacer + region, false],
    ['鎖定主體水平', 'body{overflow-x:hidden}main{margin-left:960px}', region, false],
    ['鎖定主體超高區域', 'body{overflow:hidden}', tall, false],
    ['主體只鎖水平方向', 'body{overflow-x:hidden}', spacer + region, true],
    ['鎖定根元素', 'html{overflow:hidden}', spacer + region, false],
    ['根元素禁止裁切外瀏覽', 'html{overflow:clip}', spacer + region, false],
    ['主體禁止裁切外瀏覽', 'body{overflow:clip}', spacer + region, false],
    ['鎖定視窗內層可捲動', 'html,body{height:100%}body{overflow:hidden}' + inner, scroller, true],
    ['鎖定根元素內層可捲動', 'html{overflow:hidden}' + inner, scroller, true],
    ['鎖定視窗外的內層容器', 'body{overflow:hidden}' + inner, spacer + scroller, false],
    ['鎖定卡片內層可捲動', 'article{height:160px;overflow:hidden}' + inner, card, true],
    ['裁切卡片內層可捲動', 'article{height:160px;overflow:clip}' + inner, card, true],
    ['鎖定卡片雙層捲動', 'article{height:160px;overflow:hidden}' + inner,
      '<article><section>' + spacer + scroller + '</section></article>', true],
    ['鎖定卡片水平捲動', 'article{width:280px;overflow:hidden}section{overflow:auto}main{margin-left:850px}',
      '<article><section>' + region + '</section></article>', true],
    ['外層可捲內層隱藏', 'article{height:160px;overflow:auto}section{height:120px;overflow:hidden}', card, false],
    ['外層鎖定內層仍越界', 'article{height:120px;overflow:hidden}' + inner,
      '<article>' + spacer + scroller + '</article>', false],
    ['小數外框', fractional, '<article>' + region + '</article>', true],
    ['小數外框含邊框', fractional + 'article{border:1px solid}', '<article>' + region + '</article>', true],
    ['小數行高', 'article{overflow:hidden}.mark{line-height:32.375px}', '<article>' + region + '</article>', true],
    ['小數外框實際溢出', fractional + 'article{height:32px}', '<article>' + region + '</article>', false],
    ['超出左側不可達', 'body{overflow:hidden}main{margin-left:-1px}', region, false],
    ['首屏對照', 'html{overflow-y:scroll}', region, true],
    ['一般首屏外', '', spacer + region, true],
    ['強制垂直捲軸', 'html{overflow-y:scroll}', spacer + region, true],
    ['水平隱藏使垂直自動', 'html{overflow-x:hidden}', spacer + region, true],
    ['水平捲動', 'html{overflow-x:auto}main{margin-left:960px}', region, true],
    ['根元素超高區域', 'html{overflow:auto}', tall, true],
    ['傳播至視窗的主體', 'html,body{height:100%}body{overflow:auto}', spacer + region, true],
    ['主體傳播與超高區域', 'html,body{height:100%}body{overflow:auto}', tall, true],
    ['內層自動', 'section{height:160px;overflow:auto}', scroller, true],
    ['視窗與內層', 'html{overflow-y:scroll}section{height:160px;overflow:scroll}', spacer + scroller, true],
    ['雙層容器', 'section{height:160px;overflow:auto}', '<section>' + spacer + scroller + '</section>', true],
    ['主體獨立捲動', 'html{overflow:auto}body{height:150px;overflow:auto}', spacer + region, true],
    ['主體確實裁切', 'html{overflow:auto}body{height:100px;overflow:hidden}', spacer + region, false],
    ['主體不可捲動', 'html{overflow:auto}body{height:100px;overflow:clip}', spacer + region, false],
    ['內層隱藏', 'section{height:160px;overflow:hidden}', scroller, false],
    ['內層裁切', 'section{height:160px;overflow:clip}', scroller, false],
    ['內層無法容納整區', 'section{height:160px;overflow:auto}', '<section>' + tall + '</section>', false],
    ['區域內子項仍不可見', 'section{height:160px;overflow:auto}', '<main>' + scroller.replaceAll('main', 'div') + '</main>', false],
    ['首屏外另有零高裁切', 'html{overflow:auto}.mark{height:0;overflow:hidden}', spacer +
      '<main>' + label + '<div style="height:60px"></div></main>', false],
  ]) {
    await t.test('區域捲動：' + name, async () => {
      const page = fixture('scroll', (name.startsWith('怪異模式') ? '' : '<!doctype html>') +
        '<meta charset=utf-8><style>body{margin:0}main{width:180px}' +
        '.mark{line-height:32px}' + rules + '</style>' + markup);
      // 原圖、遮罩圖及截圖後的重測均須成功，不能只依首次量測放行。
      const task = captureRegion(browser, page, { region: 'main', ready: 'main', masks: ['.mark'] },
        spec.viewport, [], spec.publicText, 'fixture', true);
      if (!allowed) return assert.rejects(task, /裁切|區域越界/);
      const { data, pixels, image } = await task;
      assert.ok(data.elements.some(e => e.masked && e.text.startsWith('hmac:')));
      assert.ok(!JSON.stringify(data).includes('清單'));
      assert.ok(image.length && pixels.length && !image.equals(pixels));
      if (markup === tall) assert.ok(data.elements.some(e => e.text === '可選條件'));
    });
  }
});

test('捲動定位矩陣：框架', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
  const { browser, fixture, root } = await htmlFixture(t);
  const { compareDesign } = await import('../scripts/lib/design-diff.mjs');
  const { captureRegion } = await import('../scripts/lib/design-region.mjs');
  const target = { ...side, frame: 'iframe', masks: ['.mark'] };
  const design = { ...spec, prototype: target, implementation: target };
  const spacer = '<div style="height:100px"></div>';
  const frame = '<iframe width="800" height="600" src="inside.html"></iframe>';
  const carrier = '<section>' + spacer + frame + '</section>';
  const locked = 'body{overflow:hidden}';
  for (const [name, rules, markup, allowed, y = 520, x = 0, innerStyle = ''] of [
    ['怪異模式可見', 'html{overflow:auto}body{height:180px;overflow:hidden}', frame, true, 50],
    ['舊式框架裁切', 'iframe{position:absolute;clip:rect(0,100px,80px,0)}', frame, false],
    ['舊式祖先裁切', 'section{position:absolute;clip:rect(0,160px,100px,0)}', carrier, false],
    ['絕對定位無裁切', 'iframe{position:absolute;clip:auto}', frame, true, 50],
    ['鎖定主體下緣', locked, spacer + frame, false],
    ['鎖定根元素下緣', 'html{overflow:hidden}', spacer + frame, false],
    ['鎖定主體右緣', locked + 'iframe{margin-left:150px}', frame, false, 80, 600],
    ['負座標無法捲入', 'iframe{margin-left:-90px}', frame, false],
    ['鎖定視窗只裁掉框外空白', locked, spacer + frame, true, 64],
    ['鎖定視窗保留預設邊距與框線', locked + 'body{margin:8px}iframe{border:2px solid}', frame, true, 32],
    ['框線和內距推過下緣', locked + 'iframe{border:3px solid;padding:6px}', frame, false, 562],
    ['一般視窗捲動', '', spacer + frame, true],
    ['外層水平捲動', 'iframe{margin-left:160px}', frame, true, 100, 600],
    ['外層隱藏', 'section{overflow:hidden;height:600px}', carrier, false],
    ['外層裁切', 'section{overflow:clip;height:600px}', carrier, false],
    ['外層部分裁切', 'section{overflow:hidden;height:640px}', carrier, false],
    ['外層繪製包含', 'section{contain:paint;height:600px}', carrier, false],
    ['外層不可見', 'iframe{opacity:0}', frame, false],
    ['外層可捲', 'section{height:280px;overflow:auto}', carrier, true],
    ['外層鎖定內層可捲', locked + 'section{height:280px;overflow:auto}', carrier, true],
    ['框內區域溢出', '', frame, false, 590],
    ['框內區域鎖定', '', frame, false, 320, 0, 'html{overflow:auto}body{height:240px;overflow:hidden}'],
    ['框內區域超過繪製包含範圍', '', frame, false, 320, 0, 'body{height:200px;contain:paint}'],
    ['外層怪異模式裁切', 'html{overflow:auto}body{height:180px;overflow:hidden}', frame, false],
    ['僅原型被裁', locked, spacer + frame, false],
    ['僅實作被裁', locked, spacer + frame, false],
  ]) {
    await t.test('框架可見性：' + name, async () => {
      fixture('inside', '<!doctype html><meta charset=utf-8><style>body{margin:0}' + innerStyle +
        'main{position:relative;left:' + x + 'px;top:' + y + 'px;width:120px;line-height:32px}</style>' +
        '<main class="done"><div class="mark">清單</div></main>');
      const base = '<meta charset=utf-8><style>body{margin:0}iframe{display:block;border:0}';
      const outer = fixture('outer', (name.includes('怪異模式') ? '' : '<!doctype html>') + base + rules + '</style>' + markup);
      const visible = fixture('visible', '<!doctype html>' + base + '</style>' + frame);
      const output = mkdtempSync(join(root, 'capture-'));
      const { results: [row] } = await compareDesign(browser, [design], {
        prototype: name === '僅實作被裁' ? visible : outer,
        implementation: name === '僅原型被裁' ? visible : outer,
      }, output);
      assert.equal(row.status, allowed ? 'PASS' : 'INCOMPLETE', row.error);
      assert.equal(readdirSync(output).length, allowed ? 2 : 0);
      if (allowed) assert.ok(row.prototype.screenshotHash && row.implementation.screenshotHash);
      else {
        assert.ok(!row.prototype && !row.implementation);
        assert.match(row.error, name === '僅實作被裁' ? /^implementation/ : /^prototype/);
        // 報告只保留側別，另查原始擷取錯誤，避免載入失敗等無關原因讓反例通過。
        await assert.rejects(captureRegion(browser, outer, target, spec.viewport, [], spec.publicText, 'fixture', true),
          /裁切|區域越界|框架不可見/);
      }
    });
  }
});

test('單邊跨框保留背景效果', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
  const { browser, fixture } = await htmlFixture(t);
  const { compareDesign } = await import('../scripts/lib/design-diff.mjs');
  const framed = { ...side, frame: 'iframe' };
  const host = fixture('host', '<!doctype html><style>body{margin:0}iframe{display:block;border:0}</style>' +
    '<iframe width="800" height="600" src="inside.html"></iframe>');
  /** 普通容器不帶角色、框線或間距，效果是唯一差異。 */
  const page = css => '<!doctype html><main class="done" style="padding:16px"><div style="' + css + '">Sample</div></main>';
  const failures = [];
  for (const css of ['backdrop-filter:invert(1)', 'mix-blend-mode:difference']) {
    for (const applied of ['內', '外', '無']) {
      fixture('inside', page(applied === '內' ? css : ''));
      const flat = fixture('outside', page(applied === '外' ? css : ''));
      for (const reverse of [false, true]) {
        const pair = reverse ? { prototype: side, implementation: framed } : { prototype: framed, implementation: side };
        const urls = reverse ? { prototype: flat, implementation: host } : { prototype: host, implementation: flat };
        const [row] = (await compareDesign(browser, [{ ...spec, ...pair }], urls)).results;
        const expected = applied === '無' ? 'PASS' : 'FAIL';
        if (row.status !== expected || !row.prototype || !row.implementation ||
            (expected === 'FAIL' && !row.differences.length)) {
          failures.push([css, applied, reverse ? '反向' : '正向', row.status]);
        }
      }
    }
  }
  // 偽元素不一定有獨立 DOM 節點。對照組也必須確實載入，不能以找不到區域代替攔截。
  const popover = '<div popover id="panel" style="inset:auto 0 0 auto">Menu</div>' +
    '<script>document.getElementById("panel").showPopover()</script>';
  const carrier = '<!doctype html><style>body{margin:0}iframe{display:block;border:0}</style>' +
    '<iframe width="800" height="600" src="inside.html"></iframe>';
  /** 控制項與文字共存，讓空內容或無法辨認的頁面不能冒充成功。 */
  const control = markup => page('').replace('</main>', markup + '</main>');
  for (const [selector, body, outer] of [
    ['[popover]::backdrop', page('') + popover, false],
    ['[popover]::backdrop', page(''), true],
    ['details::details-content', page('').replace('<div style="">Sample</div>',
      '<details open><summary>Title</summary>Sample</details>'), false],
    ['input::file-selector-button', control('<input type="file">'), false],
    ['input::-webkit-slider-runnable-track', control('<input type="range">'), false],
    ['progress::-webkit-progress-bar', control('<progress value="1" max="2"></progress>'), false],
    ['meter::-webkit-meter-bar', control('<meter value="0.5"></meter>'), false],
  ]) {
    for (const effect of ['', 'backdrop-filter:brightness(.5)', 'mix-blend-mode:difference']) {
      const rule = '<style>' + selector + '{' + effect + '}</style>';
      fixture('inside', outer ? body : body + rule);
      // 外框 popover 本體須避開整個 iframe，否則無效果對照也會先被遮擋檢查攔下。
      const nested = fixture('pseudo-host', carrier + (outer ? popover.replace('auto 0 0 auto', '0 auto auto 810px') + rule : ''));
      const flat = fixture('pseudo-flat', body);
      for (const reverse of [false, true]) {
        const pair = reverse ? { prototype: side, implementation: framed } : { prototype: framed, implementation: side };
        const urls = reverse ? { prototype: flat, implementation: nested } : { prototype: nested, implementation: flat };
        const [row] = (await compareDesign(browser, [{ ...spec, ...pair }], urls)).results;
        if (effect ? row.status === 'PASS' : row.status !== 'PASS') {
          failures.push([selector, outer, effect, reverse, row.status]);
        }
      }
    }
  }
  const closed = control('<dialog>Hidden</dialog><style>dialog::backdrop{backdrop-filter:blur(4px)}</style>');
  const same = await compareDesign(browser, [spec], {
    prototype: fixture('closed-a', closed), implementation: fixture('closed-b', closed),
  });
  assert.equal(same.status, 'PASS', JSON.stringify(failures));
  assert.deepEqual(failures, []);
});

test('本機 HTML 區域驗收', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
  const { browser, fixture, root } = await htmlFixture(t);
  const prototype = fixture('prototype', html);
  const { compareDesign } = await import('../scripts/lib/design-diff.mjs');
  /** 使用相同設定比對單一畫面。 */
  async function check(body, changes = {}, url = prototype) {
    const report = await compareDesign(browser, [{ ...spec, ...changes }], { prototype: url, implementation: fixture('actual', body) });
    return report.results[0];
  }
  await t.test('核准筆數不受透明包裝與區域外高度影響', async () => {
    const exclusions = [{ prototype: 'span', implementation: 'span', reason: '測資', approval: '核准甲' }];
    const body = html.replace('12', '13').replace('<span>', '<div><span>').replace('</span>', '</span></div>');
    assert.equal((await check(body + '<footer style="height:40px"></footer>', { exclusions })).status, 'PASS');
  });
  await t.test('相同大小的格線包裝不搶走間距容器', async () => {
    const body = html.replace('<section>', '<div style="display:grid"><section>').replace('</section>', '</section></div>');
    assert.equal((await check(body)).status, 'PASS');
    assert.equal((await check(html, {}, fixture('wrapped', body))).status, 'PASS');
  });
  await t.test('超出 iframe 的區域不發布外層像素', async () => {
    fixture('tall', html.replace('<main', '<main style="height:900px"'));
    const outer = fixture('outer', '<iframe width="800" height="600" src="tall.html"></iframe><p>外層文字</p>');
    const report = await check(html, { prototype: { ...side, frame: 'iframe' } }, outer);
    assert.equal(report.status, 'INCOMPLETE');
  });
  await t.test('雙排除仍依規格定位，不可交換', async () => {
    const exclusions = ['.total', '.page'].map(selector => ({ prototype: selector, implementation: selector,
      approval: '核准甲', reason: '筆數' }));
    const total = '<div class="total">12</div>', page = '<div class="page">34</div>';
    const a = html.replace('<span>12</span>', total + page);
    const b = html.replace('<span>12</span>', page + total);
    assert.equal((await check(b, { exclusions }, fixture('two', a))).status, 'FAIL');
  });
  await t.test('段落與儲存格的中性行內包裝不改變文字量測', async () => {
    for (const a of [html, html.replace('<p>可選條件</p>', '<table><tr><td>可選條件</td></tr></table>')]) {
      assert.equal((await check(a.replace('可選條件', '<span>可選條件</span>'), {}, fixture('inline', a))).status, 'PASS');
    }
  });
  await t.test('勾選框與單選鈕不比較不可見的值', async () => {
    const a = html.replace(controls, '<input type=checkbox><input type=radio>');
    assert.equal((await check(a.replaceAll('<input', '<input value="42"'), {}, fixture('values', a))).status, 'PASS');
  });
  await t.test('排除文字仍核對上層裝飾與首行背景', async () => {
    const exclusions = [{ prototype: 'span', implementation: 'span', reason: '測資', approval: '核准甲' }];
    const a = html.replace('<span>12</span>', '<div class="wrap"><span>12</span></div>');
    for (const rule of ['.wrap{text-decoration:line-through}', '.wrap::first-line{background-color:red}']) {
      const b = a.replace('</style>', rule + '</style>');
      assert.notEqual((await check(b, { exclusions }, fixture('decoration', a))).status, 'PASS');
    }
  });
  for (const [name, before, after] of [
    ['彈性圖示按鈕', '<button style="display:flex"><svg width="8" height="8"></svg>儲存</button>',
      '<button style="display:flex"><svg width="8" height="8"></svg><span>儲存</span></button>'],
    ['彈性勾選標籤', '<label style="display:flex"><input type="checkbox">同意</label>',
      '<label style="display:flex"><input type="checkbox"><span>同意</span></label>'],
    ['格線與隱藏項', '<button style="display:grid"><i hidden></i>甲</button>',
      '<button style="display:grid"><i hidden></i><span>甲</span></button>'],
    ['彈性空白', '<div style="display:flex"><span>總數</span> <span>12</span></div>',
      '<div style="display:flex"><span>總數</span><span>12</span></div>'],
    ['彈性多欄', '<div style="display:flex"><span>總數</span><span>12</span></div>',
      '<div style="display:flex"><div>總數</div><div>12</div></div>'],
    ['彈性單欄', '<div style="display:flex"><span>甲</span></div>', '<div style="display:flex"><div>甲</div></div>'],
    ['無綁定標籤', '<div><span>甲</span><button>乙</button></div>', '<div><label>甲</label><button>乙</button></div>'],
    ['連結底線', '<a href="x">甲</a>', '<a href="x"><span>甲</span></a>'],
    // 用同一字型的字形比較區塊包裝，避免後備字型改變行盒高度。
    ['區塊連結', '<a href="x">A</a>', '<a href="x"><div>A</div></a>'],
    ['區塊按鈕', '<button>甲</button>', '<button><div>甲</div></button>'],
    ['區塊標題', '<h3>甲</h3>', '<h3><div>甲</div></h3>'],
    ['區塊清單', '<ul><li>甲</li></ul>', '<ul><li><div>甲</div></li></ul>'],
    ['區塊筆數', '共 <span id="count">12</span> 筆', '<div>共 <span id="count">13</span> 筆</div>'],
    ['區塊儲存格', '甲', '<div>甲</div>'],
    ['圖示按鈕', '<button><svg width="8" height="8"></svg>儲存</button>',
      '<button><svg width="8" height="8"></svg><span>儲存</span></button>'],
    ['彈性按鈕', '<button style="display:flex">儲存</button>', '<button style="display:flex"><span>儲存</span></button>'],
    ['大小寫', '<button style="text-transform:uppercase">save</button>',
      '<button style="text-transform:uppercase"><span>save</span></button>'],
    ['文字節點', '<p>共12筆</p>', '<p>共<!-- -->12<!-- -->筆</p>'],
    ['勾選標籤', '<label><input type="checkbox">同意</label>', '<label><input type="checkbox"><span>同意</span></label>'],
    ['混合筆數', '<p>共 <span id="count">12</span> 筆</p>', '<p><span>共 <span id="count">13</span> 筆</span></p>'],
    ['清單', '<ul><li>甲</li></ul>', '<ul><li><span>甲</span></li></ul>'],
    ['複審分組', '<h2>清單</h2><div>說明</div><div>內容</div>', '<div><h2>清單</h2><div>說明</div></div><div>內容</div>'],
    ['複審段落', '<h2>清單</h2><div>說明</div>', '<h2>清單</h2><p style="margin:0">說明</p>'],
    ['複審區域筆數', '<div><h2>清單</h2></div><span>12</span>', '<div><h2>清單</h2></div><div><span>12</span></div>'],
    ['複審彈性數量', '<button style="display:flex">儲存<span>3</span></button>',
      '<button style="display:flex"><span>儲存</span><span>3</span></button>'],
    ['複審標題', '<div><h3>標題</h3><p style="margin:0">說明</p></div>', '<div><h3>標題</h3><div>說明</div></div>'],
    ['複審內距', '<section><div style="padding:4px">甲</div><span>乙</span></section>',
      '<section><div style="padding:4px">甲</div><div>乙</div></section>'],
    ['複審字行清單', '<ul><li>項目<ul><li>子項</li></ul></li></ul>', '<ul><li><span>項目</span><ul><li>子項</li></ul></li></ul>'],
    ['複審字行標題', '<h2>清單</h2>說明', '<h2>清單</h2><span>說明</span>'],
    ['複審字行空白', '<button style="display:flex"><span>儲存</span> <span>3</span></button>',
      '<button style="display:flex"><span>儲存</span><span>3</span></button>'],
    ['複審字行卡片', '<a href="x"><div>標題</div>\n<div>說明</div></a>', '<a href="x"><div>標題</div><div>說明</div></a>'],
    ['複審字行數量', '<div style="display:flex">總數<span>12</span></div>',
      '<div style="display:flex"><span>總數</span><span>12</span></div>'],
    ['複審字行區段', '<h2>清單</h2><div>說明</div>', '<h2>清單</h2><section>說明</section>'],
    ['複審字行圖示', '<div style="display:flex"><svg width="8" height="8"></svg>說明</div>',
      '<div style="display:flex"><svg width="8" height="8"></svg><span>說明</span></div>'],
    ['複審字行排除', '<div style="display:flex">共<span id="count">12</span></div>',
      '<div style="display:flex"><span>共</span><span id="count">13</span></div>'],
    ['複審字行容器', '<div><h3>標題</h3>說明</div>', '<div><h3>標題</h3><span>說明</span></div>'],
    ['複審字行空格筆數', '<p>共 <span id="count">12</span> 筆</p>',
      '<p><span>共</span> <span id="count">13</span> <span>筆</span></p>'],
    ['複審字行空格粗體', '<p>說明 <b>乙</b></p>', '<p><span>說明</span> <b>乙</b></p>'],
    ['複審字行隱藏', '<p>共12 筆</p>', '<p>共<span hidden>約</span>12 筆</p>'],
    ['複審字行換行', '<p>說明<br>\n第二行</p>', '<p>說明<br>第二行</p>'],
    ['複審字行折行中文', '<p style="width:3em">說明 內容</p>',
      '<p style="width:3em"><span>說明</span> <span>內容</span></p>'],
    ['複審字行折行英文', '<p style="width:5ch;font-family:monospace">save items</p>',
      '<p style="width:5ch;font-family:monospace"><span>save</span> <span>items</span></p>'],
    ['複審字行折行空白', '<p style="width:3em">說明 內容</p>',
      '<p style="width:3em"><span>說明</span>   <span>內容</span></p>'],
    ['一般區塊', '<div>甲</div>', '<div><span>甲</span></div>'],
    ['內含按鈕', '<button>甲</button>', '<span><button>甲</button></span>'],
    ['內含連結', '<a href="x">甲</a>', '<span><a href="x">甲</a></span>'],
    ['巢狀排除', '<span><span id="count">12</span></span>', '<span><span id="count">13</span></span>'],
    ['跨層排除', '<p><span id="count">12</span></p>', '<p><span><span id="count">13</span></span></p>'],
    ['區域外底色', '<style>body{background:red}</style><span id="count">12</span>',
      '<style>body{background:blue}</style><span id="count">13</span>'],
  ]) {
    await t.test('中性包裝及文字歸屬：' + name, async () => {
      const exclusions = before.includes('count')
        ? [{ prototype: '#count', implementation: '#count', reason: '測資', approval: '核准甲' }] : [];
      // 行內連結與區塊子元素須使用相同行盒高度。
      const cell = name === '區塊連結' ? '<td style="font:16px/17px Arial">' : '<td>';
      /** 阻止標題外距折疊，讓截圖邊界落在整像素，避免截入一列外層底色。 */
      const page = body => name.startsWith('複審')
        ? '<!doctype html><meta charset=utf-8><main class="done" style="display:flow-root">' + body + '</main>'
        : html.replace('<main ', '<main style="background:white;display:flow-root;height:300px" ').replace(controls,
        '<table><tr>' + cell + body + '</td></tr></table>');
      assert.equal((await check(page(after), { exclusions }, fixture('plain', page(before)))).status, 'PASS');
      if (name.startsWith('複審')) {
        assert.equal((await check(page(before), { exclusions }, fixture('reverse', page(after)))).status, 'PASS');
        if (name.startsWith('複審字行')) {
          const changed = after.replace(/說明|共|項目|儲存|總數|save/, '異');
          const result = await check(page(changed), { exclusions }, fixture('unchanged', page(before)));
          assert.ok(result.differences.some(d => d.kind === '文字不同'));
        }
      }
    });
  }
  await t.test('字行組合表涵蓋一般區塊、彈性、格線、按鈕、連結和清單', async () => {
    /** 固定同一排版，同頁交叉測試文字包裝及相鄰圖形、控制項、標題、區塊與文字。 */
    function matrix(wrapped) {
      let body = '<!doctype html><meta charset=utf-8><style>p,h3{margin:0}li{list-style:none}</style><main class="done">';
      let index = 0;
      for (const start of ['div', 'div style="display:flex"', 'div style="display:grid"', 'button', 'a href="x"', 'li']) {
        for (const sibling of ['', '<svg width="8" height="8"></svg>', '<input type="checkbox">',
          '<h3>標題</h3>', '<div>區塊</div>', '<span>文字</span>']) {
          if (start === 'button' && sibling.includes('input')) continue;
          const tag = start.split(' ')[0];
          const text = '樣本' + ++index;
          const inline = sibling.startsWith('<span') || sibling.startsWith('<svg') || sibling.startsWith('<input');
          const wrapper = inline || tag === 'a' ? 'span' : ['span', 'div', 'p', 'section'][index % 4];
          const content = wrapped ? '<' + wrapper + '>' + text + '</' + wrapper + '>' : text;
          body += '<div><' + start + '>' + sibling + content + '</' + tag + '></div>';
        }
      }
      return body + '</main>';
    }
    for (const wrapped of [true, false]) {
      const report = await check(matrix(wrapped), {}, fixture('matrix', matrix(!wrapped)));
      assert.equal(report.status, 'PASS', JSON.stringify({ wrapped, error: report.error,
        differences: report.differences.slice(0, 2) }));
    }
  });
  /** 獨立量測含文字控制項，保留另一段文字以驗證配對範圍。 */
  async function textCase(before, after, changes = {}) {
    const page = '<!doctype html><meta charset=utf-8><main class="done" style="padding:16px"><div>其他</div>';
    return check(page + after + '</main>', changes, fixture('text-case', page + before + '</main>'));
  }
  // 區塊沒有 row 角色時，刪列或插列會讓另一列的同名項占用原本座標。
  for (const [layout, style] of [['一般', ''], ['彈性', 'display:flex'],
    ['格線', 'display:grid;grid-template-columns:60px 80px']]) {
    /** 以固定列高建立沒有可依賴的 DOM 身分的列表。 */
    function rows(labels, shift = 0) {
      return '<div style="height:' + shift + 'px"></div>' + [...labels].map(label =>
        '<div style="' + style + '"><span style="display:inline-block;width:60px">' + label +
        '</span><button style="height:32px;width:80px">編輯</button></div>').join('');
    }
    const all = rows('甲乙丙');
    for (const [name, a, b] of [['相同', all, all], ['換序', all, rows('乙甲丙')],
      ['刪首', all, rows('乙丙')], ['刪中', all, rows('甲丙')], ['插首', rows('乙丙'), all],
      ['插中', rows('甲丙'), all], ['下移', all, rows('甲乙丙', 32)], ['上移', rows('甲乙丙', 32), all]]) {
      await t.test('無語意列：' + layout + name, async () => {
        const result = await textCase(a, b);
        assert.equal(result.status === 'PASS', name === '相同', result.error);
        assert.ok(result.prototype && result.implementation, result.error);
        assert.equal(result.differences.some(d => d.kind === '順序不同'), name === '換序');
        if (name.startsWith('刪')) assert.ok(result.differences.some(d => d.kind === '缺少'));
        if (name.startsWith('插')) assert.ok(result.differences.some(d => d.kind === '多出'));
      });
    }
  }
  const ink = '<span style="display:contents">清單</span>';
  const visibleInk = '<div>' + ink + '</div>';
  // 即使內層裁掉文字，原字行仍在截圖區域內，避免由外層越界檢查代為攔截。
  const reserve = '<div style="height:64px"></div>';
  for (const [name, style, body = ink] of [
    ['零高', 'height:0;overflow:hidden'], ['零寬', 'width:0;overflow:hidden'],
    ['零高裁切', 'height:0;overflow:clip'], ['零寬自動', 'width:0;overflow:auto'],
    ['有邊框無內容高度', 'height:0;overflow:hidden;border:1px solid'],
    ['跨層', 'height:0;overflow:hidden', '<div>' + ink + '</div>'],
    ['多層無框', 'width:0;overflow:clip', '<div style="display:contents">' + ink + '</div>'],
    ['一般文字', 'height:0;overflow:hidden', '<span>清單</span>'],
    ['非零完全裁切', 'height:10px;overflow:hidden', '<div style="margin:0;height:18px"></div>' + ink],
  ]) {
    const clipped = '<div style="' + style + '">' + body + '</div>';
    await t.test('文字裁切：' + name, async () => {
      const result = await textCase(clipped + reserve, clipped + reserve);
      assert.equal(result.status, 'INCOMPLETE');
      assert.ok(!result.prototype && !result.implementation);
    });
  }
  for (const [name, a, b, expected] of [
    ['只裁原型', '<div style="height:0;overflow:hidden">' + ink + '</div>', visibleInk, 'INCOMPLETE'],
    ['只裁實作', visibleInk, '<div style="width:0;overflow:clip">' + ink + '</div>', 'INCOMPLETE'],
    ['足夠空間', '<div style="height:48px;overflow:hidden">' + ink + '</div>', null, 'PASS'],
    ['零高可溢出', '<div style="height:0;overflow:visible">' + ink + '</div><div style="height:40px"></div>', null, 'PASS'],
  ]) {
    await t.test('文字裁切：' + name, async () => {
      const result = await textCase(a + reserve, (b ?? a) + reserve);
      assert.equal(result.status, expected, result.error);
      if (expected === 'PASS') assert.ok(result.prototype.elements.some(e => e.text === '清單'));
      else assert.ok(!result.prototype && !result.implementation);
    });
  }
  // 固定字型與字集，避免中英混排時基線對齊與 flex 拉伸產生真實像素差。
  const line = '<div style="font:16px Arial">';
  const inlineParts = line + '<span style="display:inline-block">Qty</span><span style="display:inline-block">12</span></div>';
  const flexParts = inlineParts.replace('font:', 'display:flex;font:');
  for (const [name, a, b, same] of [
    ['行內對彈性', inlineParts, flexParts, true], ['彈性對行內', flexParts, inlineParts, true],
    ['一般文字對彈性', line + 'Qty12</div>', flexParts, true],
    ['多片段', inlineParts.replace('12', '1</span><span style="display:inline-block">2'),
      flexParts.replace('12', '1</span><span style="display:inline-block">2'), true],
    ['間距', inlineParts, flexParts.replace('display:flex', 'display:flex;gap:8px'), false],
    ['字色', flexParts, flexParts.replace('inline-block">12', 'inline-block;color:red">12'), false],
    ['換序', inlineParts, flexParts.replace('Qty', 'temp').replace('12', 'Qty').replace('temp', '12'), false],
    ['換行', inlineParts, flexParts.replace('display:flex', 'display:flex;flex-direction:column'), false],
    ['改字', inlineParts, flexParts.replace('12', '13'), false],
    ['改角色', inlineParts, flexParts.replace('<span', '<span role="heading"'), false],
  ]) {
    await t.test('文字等效：' + name, async () => {
      const result = await textCase(a, b);
      assert.equal(result.status === 'PASS', same, result.error);
      assert.ok(result.prototype && result.implementation);
      if (same) assert.equal(result.prototype.visualHash, result.implementation.visualHash);
      if (name === '改字') assert.ok(result.differences.some(d => d.kind === '文字不同'));
      if (name === '換序') assert.ok(result.differences.some(d => d.kind === '順序不同'));
    });
  }
  const swatch = '<div style="background:blue;width:16px;height:10px"></div>';
  for (const [name, width, before, after, changed] of [
    ['折行空白', '2em', '說明內容', '<span>說明</span> <span>內容</span>', false],
    ['折行反向', '2em', '<span>說明</span> <span>內容</span>', '說明內容', false],
    ['可見空白', '20em', '說明內容', '說明 內容', true],
    ['文字實變', '2em', '說明內容', '說明 項目', true],
    ['可見不斷行空格', '20em', '說明內容', '說明&nbsp;內容', true],
  ]) {
    await t.test('字行局部證據：' + name, async () => {
      const open = '<div style="width:' + width + '">';
      const result = await textCase(open + before + '</div>' + swatch,
        open + after + '</div>' + swatch.replace('blue', 'red'));
      assert.equal(result.status, 'FAIL', result.error);
      assert.ok(result.differences.some(d => d.property === 'background-color'));
      assert.equal(result.differences.some(d => d.kind === '文字不同'), changed);
    });
  }
  for (const tag of ['button', 'h2']) {
    await t.test('字行平移與子項限制 ' + tag, async () => {
      const a = '<' + tag + ' style="position:relative;left:0px;width:100px;height:40px;margin:0">甲</' + tag + '>';
      const b = a.replace('left:0', 'left:1');
      const rule = { tolerance: { x: 1 } };
      assert.equal((await textCase(a, b, rule)).status, 'PASS');
      assert.equal((await textCase(b, a, rule)).status, 'PASS');
      assert.notEqual((await textCase(a, b.replace('left:1', 'left:2'), rule)).status, 'PASS');
      for (const value of [a, b]) {
        const inner = value.replace('甲', '<span style="position:relative;left:1px">甲</span>');
        assert.notEqual((await textCase(a, inner, rule)).status, 'PASS');
      }
    });
  }
  await t.test('字行置中和靠右改字皆須分類，多段移位不可猜測', async () => {
    for (const align of ['center', 'right']) {
      const a = '<button style="width:140px;text-align:' + align + '">儲存</button>';
      const result = await textCase(a, a.replace('儲存', '刪除資料'));
      assert.equal(result.status, 'FAIL');
      assert.ok(result.differences.some(d => d.kind === '文字不同'));
    }
    const multi = '<div style="text-align:right"><div>甲</div><div>乙</div></div>';
    assert.equal((await textCase(multi, multi.replace('甲', '丙丁').replace('乙', '戊己'))).status, 'INCOMPLETE');
  });
  await t.test('字行移除換行或顯示隱藏元素不可通過', async () => {
    for (const a of ['<p>共<span hidden>約</span>12 筆</p>', '<p>說明<br>第二行</p>']) {
      assert.notEqual((await textCase(a, a.replace(/ hidden|<br>/, ''))).status, 'PASS');
    }
  });
  for (const width of [375, 960]) {
    await t.test('畫面組合：同稿窄版與寬版獨立判定 ' + width, async () => {
      const page = html.replace('</style>', '@media(max-width:480px){section{flex-direction:column}}</style>');
      const result = await check(html, { viewport: { width, height: 720 } }, fixture('responsive', page));
      assert.equal(result.status, width === 375 ? 'FAIL' : 'PASS');
      if (width === 375) assert.ok(result.differences.some(d => d.property === 'flex-direction'));
    });
  }
  await t.test('畫面組合：字體、外觀、幾何與狀態逐項留證', async () => {
    const a = '<button aria-pressed="false" style="width:120px;height:50px;font:400 14px serif;' +
      'color:black;background:white;border:1px solid black;border-radius:0;padding:2px;margin:0">選項</button>';
    const b = '<button aria-pressed="true" style="width:150px;height:60px;font:700 19px monospace;' +
      'color:blue;background:red;border:4px dashed green;border-radius:10px;padding:6px;margin:5px">選項</button>';
    const result = await textCase(a, b);
    assert.equal(result.status, 'FAIL');
    for (const key of ['font-family', 'font-size', 'font-weight', 'color', 'background-color', 'border-top-width',
      'border-top-color', 'border-top-style', 'border-top-left-radius', 'padding-left', 'margin-top', 'width', 'height', 'control']) {
      const item = result.differences.find(d => d.property === key);
      assert.ok(item?.prototype.locator && item.implementation.locator, key);
      assert.equal(item.id, spec.id);
      assert.notEqual(item.expected, item.actual);
    }
  });
  await t.test('畫面組合：相同標題文字不可取代正確層級及按鈕列數量', async () => {
    const heading = await check(html.replaceAll('h2', 'h3'));
    assert.ok(heading.differences.some(d => d.property === 'level' && d.expected === 2 && d.actual === 3));
    const extra = await check(html.replace(controls, controls + controls));
    assert.notEqual(extra.status, 'PASS');
    assert.ok(extra.differences.some(d => d.kind === '重複'));
  });
  await t.test('畫面組合：混合行內包裝及不可見節點不得改變排版', async () => {
    const plain = '<div>甲 乙 <b>丙</b> 丁</div><p>第一行<br>第二行</p><div>清單</div>';
    const wrapped = '<div><span>甲</span> <span>乙</span> <b>丙</b> <span>丁</span></div>' +
      '<p>第一行\n<br>\n<span>第二行</span></p><div>清<!--註解--><template>隱藏</template><i hidden>隱藏</i>單</div>';
    for (const [a, b] of [[plain, wrapped], [wrapped, plain]]) assert.equal((await textCase(a, b)).status, 'PASS');
    assert.notEqual((await textCase(plain, wrapped.replace('甲</span> ', '甲</span>'))).status, 'PASS');
  });
  await t.test('畫面組合：核准排除需理由、唯一定位，保留相鄰文字與本身外觀', async () => {
    const exclusion = { prototype: '.n', implementation: '.n', reason: '筆數', approval: '決議甲' };
    const a = '<p>共 <span class="n">12</span> 筆</p>';
    const b = a.replace('12', '13');
    const rule = { exclusions: [exclusion] };
    const pass = await textCase(a, b, rule);
    assert.equal(pass.status, 'PASS');
    assert.deepEqual(pass.exclusions, rule.exclusions);
    for (const change of [{ reason: ' ' }, { approval: '' }, { prototype: '.missing' }, { implementation: '.missing' }]) {
      assert.equal((await textCase(a, b, { exclusions: [{ ...exclusion, ...change }] })).status, 'INCOMPLETE');
    }
    assert.equal((await textCase(a, b + b, rule)).status, 'INCOMPLETE');
    assert.notEqual((await textCase(a, b.replace('筆', '頁'), rule)).status, 'PASS');
    assert.notEqual((await textCase(a, b.replace('class=', 'style="color:blue" class='), rule)).status, 'PASS');
  });
  await t.test('折行邊界：同文按鈕改寬仍須定位，零容差不得放行位移', async () => {
    const button = '<button style="width:100px">編輯</button>';
    const a = button + '<br>' + button;
    const b = a.replace('100px', '120px');
    for (const [from, to] of [[a, b], [b, a]]) {
      const result = await textCase(from, to);
      assert.equal(result.status, 'FAIL');
      assert.ok(result.differences.some(d => d.property === 'width'));
    }
    const exact = { tolerance: { x: 0, y: 0 } };
    assert.equal((await textCase(button, button, exact)).status, 'PASS');
    assert.equal((await textCase(button, button.replace('width:', 'position:relative;left:1px;width:'), exact)).status, 'FAIL');
  });
  // 上一版審查剩餘的誤報。畫面等價要雙向比較，且同批驗證真差異仍會被攔截。
  for (const [name, style, before, after] of [
    ['中文折行', 'width:2em', '說明內容', '<span>說明</span> <span>內容</span>'],
    ['折行空格獨立包裝', 'width:3em', '說明 內容', '<span>說明</span><span> </span><span>內容</span>'],
    ['英文折行巢狀空格', 'font-family:monospace;width:5ch', 'save items', 'save<span><span> </span></span>items'],
    ['零字級間隔', 'font-size:0', '<span style="font-size:16px">甲</span><span style="font-size:16px">乙</span>',
      '<span style="font-size:16px">甲</span> <span style="font-size:16px">乙</span>'],
    ['可見空格包裝', '', '說明 內容', '說明<span> </span>內容'],
    ['內嵌區塊', '', '說明內容', '說明<span style="display:inline-block">內容</span>'],
    ['無框公開文字', '', '清單', '<span style="display:contents">清單</span>'],
  ]) {
    await t.test('後續審查：' + name, async () => {
      const a = '<div style="' + style + '">' + before + '</div>';
      const b = '<div style="' + style + '">' + after + '</div>';
      for (const [from, to] of [[a, b], [b, a]]) assert.equal((await textCase(from, to)).status, 'PASS');
      assert.notEqual((await textCase(a, b.replace(/內容|items|乙|清單/, '異動'))).status, 'PASS');
    });
  }
  for (const [name, a, b] of [
    ['可見空白', '甲 乙', '甲乙'],
    ['保留空白', '<pre>甲  乙</pre>', '<pre>甲 乙</pre>'],
    ['內嵌邊框', '甲乙', '甲<span style="display:inline-block;border:1px solid">乙</span>'],
    ['內外距', '<div style="padding-left:10px">甲</div>', '<div style="margin-left:10px">甲</div>'],
    ['無框改色', '清單', '<span style="display:contents;color:red">清單</span>'],
    ['裁切輔助語意', '<button>甲</button>',
      '<button>甲<span style="position:absolute;width:1px;height:1px;clip:rect(0,0,0,0);overflow:hidden">乙</span></button>'],
  ]) {
    await t.test('後續審查：保留差異 ' + name, async () => {
      assert.notEqual((await textCase(a, b)).status, 'PASS');
    });
  }
  await t.test('後續審查：同名按鈕改寬推動相鄰項', async () => {
    const a = '<button style="width:100px">編輯</button>'.repeat(2);
    const b = a.replace('100px', '120px');
    for (const [from, to] of [[a, b], [b, a]]) {
      const result = await textCase(from, to);
      assert.equal(result.status, 'FAIL');
      assert.ok(result.differences.some(d => d.property === 'width'));
      assert.ok(result.differences.some(d => d.property === 'x'));
      assert.ok(!result.differences.some(d => d.kind === '順序不同'));
    }
  });
  for (const [name, markup, attribute] of [
    ['輸入唯讀', '<input>', 'readonly'], ['多行唯讀', '<textarea></textarea>', 'readonly'],
    ['語意唯讀', '<input>', 'aria-readonly="true"'], ['目前頁', '<a href="x">甲</a>', 'aria-current="page"'],
    ['目前步驟', '<a href="x">甲</a>', 'aria-current="step"'], ['無效值', '<input>', 'aria-invalid="true"'],
    ['拼字', '<input>', 'aria-invalid="spelling"'], ['語法', '<input>', 'aria-invalid="grammar"'],
  ]) {
    await t.test('後續審查：核對' + name, async () => {
      const result = await textCase(markup, markup.replace('>', ' ' + attribute + '>'));
      assert.equal(result.status, 'FAIL');
      assert.ok(result.differences.some(d => d.kind === '狀態不同'));
    });
  }
  await t.test('後續審查：ARIA 預設與不可信值', async () => {
    assert.equal((await textCase('<input>', '<input aria-invalid="false" aria-current="false" aria-readonly="false">')).status, 'PASS');
    for (const name of ['aria-readonly', 'aria-current', 'aria-invalid']) {
      const result = await textCase('<input>', '<input ' + name + '="untrusted-value">');
      assert.equal(result.status, 'INCOMPLETE');
      assert.ok(!JSON.stringify(result).includes('untrusted-value'));
    }
  });
  for (const [kind, labels] of [['重複', ['甲', '乙', '甲']], ['順序不同', ['乙', '甲']],
    ['缺少', ['甲']], ['多出', ['甲', '乙', '丙']], ['文字不同', ['甲', '丙']]]) {
    await t.test('後續審查：相鄰片段' + kind, async () => {
      const parts = values => values.map(value => '<span>' + value + '</span>').join('');
      const result = await textCase(parts(['甲', '乙']), parts(labels));
      assert.equal(result.status, 'FAIL');
      assert.ok(result.differences.some(d => d.kind === kind));
      assert.doesNotMatch(JSON.stringify(result), /[甲乙丙]/);
    });
  }
  for (const gap of ['&nbsp;', '&#x3000;']) {
    await t.test('組合邊界：跨標籤空白 ' + gap, async () => {
      const a = ('<div>甲' + gap + '乙</div>').repeat(3);
      const b = '<div><span>甲</span>' + gap + '<span>乙</span></div>' +
        '<div><span>甲' + gap + '</span>乙</div><div>甲<span>' + gap + '乙</span></div>';
      for (const [from, to] of [[a, b], [b, a]]) assert.equal((await textCase(from, to)).status, 'PASS');
      assert.notEqual((await textCase(a, b.replaceAll(gap, ''))).status, 'PASS');
    });
  }
  const wide = '<p style="font-family:monospace;width:200px">save items</p>';
  const narrow = wide.replace('200px', '5ch');
  const approved = { publicText: ['save items'] };
  await t.test('折行契約：只改寬度不要報改字', async () => {
    const result = await textCase(wide, narrow, approved);
    assert.ok(result.differences.some(d => d.property === 'width'));
    assert.ok(!result.differences.some(d => d.kind === '文字不同'));
  });
  for (const [name, markup] of [['公開', narrow], ['無框', narrow.replace('save items', '<span style="display:contents">save items</span>')],
    ['拆分', narrow.replace('save items', '<span>save</span><span> </span><span>items</span>')]]) {
    await t.test('折行契約：' + name + '核對原始公開文案', async () => {
      const result = await textCase(markup, markup, approved);
      assert.equal(result.status, 'PASS');
      assert.ok(result.prototype.elements.some(e => !e.masked && e.text === 'save items'));
    });
  }
  await t.test('折行契約：零寬間隔不得借用另一段公開資格', async () => {
    const result = await textCase(narrow, narrow, { publicText: ['saveitems'] });
    assert.equal(result.status, 'PASS');
    assert.doesNotMatch(JSON.stringify(result), /save ?items/);
    for (const data of [result.prototype, result.implementation]) {
      assert.ok(data.elements.some(e => e.masked && e.text.startsWith('hmac:') && e.locator.includes(':nth-child(2)')));
    }
  });
  await t.test('折行契約：行高較小的公開字行可安全截圖', async () => {
    const body = '<main class="done" style="padding:16px"><span class="private">私密</span>' +
      narrow.replace('5ch', '5ch;line-height:1') + '</main>';
    const target = { ...side, masks: ['.private'] };
    const report = await compareDesign(browser, [{ ...spec, ...approved, prototype: target, implementation: target }],
      { prototype: fixture('wrap-a', body), implementation: fixture('wrap-b', body) }, mkdtempSync(join(root, 'wrapped-')));
    assert.equal(report.status, 'PASS');
    assert.ok(report.results[0].implementation.elements.some(e => !e.masked && e.text === 'save items'));
  });
  const publicSpan = '<span style="display:contents">清單</span>';
  for (const [layout, item] of [['單層', publicSpan],
    ['多層', '<div style="display:contents">' + publicSpan + '</div>'],
    ['隔層', '<div>' + publicSpan + '</div>']]) {
    const shown = '<div>' + item + '</div>';
    const hidden = '<div style="opacity:0">' + item + '</div>';
    for (const [state, a, b] of [['兩側透明', hidden, hidden], ['原型透明', hidden, shown],
      ['實作透明', shown, hidden], ['兩側可見', shown, shown]]) {
      await t.test('無框可見性：' + layout + state, async () => {
        const result = await textCase(a, b);
        if (state === '兩側可見') {
          assert.equal(result.status, 'PASS', result.error);
          for (const data of [result.prototype, result.implementation]) {
            assert.ok(data.elements.some(e => !e.masked && e.text === '清單'));
          }
        } else {
          assert.equal(result.status, 'INCOMPLETE');
          assert.ok(!result.prototype && !result.implementation);
        }
      });
    }
  }
  const adjacent = publicSpan + '私密';
  const nested = '<span style="display:contents">清單<span>私密</span></span>';
  for (const [name, a, b] of [['相鄰', adjacent, adjacent], ['內嵌', nested, nested],
    ['原型內嵌', nested, adjacent], ['實作內嵌', adjacent, nested]]) {
    await t.test('混合遮罩：' + name, async () => {
      // 上方色塊為必填的手動遮罩，與下方唯一的私密文字分離。
      const page = '<!doctype html><meta charset=utf-8><main class="done" style="padding:16px;background:white">' +
        '<div class="anchor" style="width:20px;height:12px;background:blue"></div>';
      const target = { ...side, masks: ['.anchor'] };
      const output = mkdtempSync(join(root, 'mixed-'));
      const report = await compareDesign(browser, [{ ...spec, prototype: target, implementation: target }],
        { prototype: fixture('mixed-a', page + a + '</main>'), implementation: fixture('mixed-b', page + b + '</main>') }, output);
      assert.doesNotMatch(JSON.stringify(report), /私密/);
      if (name !== '相鄰') {
        assert.equal(report.status, 'INCOMPLETE');
        assert.deepEqual(readdirSync(output), []);
        return;
      }
      assert.equal(report.status, 'PASS', report.results[0].error);
      const viewer = await browser.newPage();
      try {
        for (const data of [report.results[0].prototype, report.results[0].implementation]) {
          const line = data.elements.find(e => e.masked && e.text.startsWith('hmac:'));
          assert.ok(line);
          await assertBlackMask(viewer, output, data, line.box);
        }
      } finally { await viewer.close(); }
    });
  }
  await t.test('後續審查：同文拆合不能誤報增減', async () => {
    assert.equal((await textCase('甲乙', '<span>甲</span><span>乙</span>')).status, 'PASS');
  });
  await t.test('中性包裝仍須驗字色和改字', async () => {
    for (const label of ['新增', '<div style="color:red">全部</div>']) {
      assert.notEqual((await check(html.replace('全部', label))).status, 'PASS');
    }
  });
  await t.test('區域根節點旁的中性包裝不影響未排除文字', async () => {
    const body = html.replace('<span>12</span>', '<div><span>12</span></div>');
    assert.equal((await check(body)).status, 'PASS');
    assert.equal((await check(html, {}, fixture('counter', body))).status, 'PASS');
    assert.notEqual((await check(body.replace('12', '13'))).status, 'PASS');
  });
  await t.test('同稿、不同包裝及 iframe', async () => {
    const failures = [];
    /** 跑完各組再彙整，只顯示階段及差異類型，不輸出畫面文字、網址或截圖。 */
    function expectMatch(stage, result, expected = 'PASS') {
      const differences = result.differences ?? [];
      if (result.status === expected && (expected === 'PASS' || differences.some(d => d.kind === '文字不同'))) return;
      const types = differences.map(d => d.kind + '/' + d.property);
      failures.push([stage, result.status, ...types].join(' '));
    }
    const wrapped = '<div class="other">' + title + '</div>';
    expectMatch('同稿', await check(html));
    expectMatch('不同包裝', await check(html.replace(title, wrapped)));
    // 外距折疊會讓標題的 em 外距成為截圖起點。固定整像素邊界，保留框內外完整的文字與按鈕。
    const page = html.replace('<style>', '<style>main{display:flow-root;background:white;padding:8px}' +
      'h2,p{margin:16px 0}main,button{line-height:32px}');
    fixture('inside', page);
    const frame = fixture('frame', '<!doctype html><meta charset=utf-8><style>body{margin:0}iframe{display:block;border:0}</style>' +
      '<iframe width=800 height=600 src="inside.html"></iframe>');
    const framed = { prototype: { ...side, frame: 'iframe' } };
    expectMatch('跨框同稿', await check(page, framed, frame));
    expectMatch('跨框不同包裝', await check(page.replace(title, wrapped), framed, frame));
    expectMatch('跨框改字', await check(page.replace('全部', '其他'), framed, frame), 'FAIL');
    // 保留標題與段落的預設外距，只隔離外距折疊，讓框內外從相同的整像素邊界截圖。
    const defaults = html.replace('<style>', '<style>main{display:flow-root;background:white}');
    fixture('defaults', defaults);
    const original = fixture('original', '<!doctype html><style>body{margin:0}iframe{display:block;border:0}</style>' +
      '<iframe width=800 height=600 src="defaults.html"></iframe>');
    expectMatch('預設外距跨框同稿', await check(defaults, framed, original));
    expectMatch('預設外距跨框不同包裝', await check(defaults.replace(title, wrapped), framed, original));
    // 未隔離外距的原始 HTML 也須在相同的嵌入環境下保有完全一致的像素。
    fixture('wrapped', html.replace(title, wrapped));
    const embed = '<!doctype html><style>body{margin:0}iframe{display:block;border:0}</style>' +
      '<iframe width=800 height=600 src="prototype.html"></iframe>';
    expectMatch('原稿雙框不同包裝', await check(embed.replace('prototype.html', 'wrapped.html'),
      { ...framed, implementation: framed.prototype }, fixture('embedded-original', embed)));
    const host = fixture('original-host', embed);
    const actual = html.replace(title, wrapped);
    expectMatch('原稿單邊跨框同稿', await check(html, framed, host));
    const result = await check(actual, framed, host);
    expectMatch('原稿單邊跨框不同包裝', result);
    expectMatch('反向跨框', await check(embed, { implementation: framed.prototype }, fixture('reverse-page', actual)));
    expectMatch('原稿單邊跨框重測', await check(actual, framed, host));
    const dot = '<div style="width:1px;height:1px;background:rgb(10,20,30)"></div>';
    const dotted = html.replace('</main>', dot + '</main>');
    fixture('dot', dotted);
    const dotHost = fixture('dot-host', embed.replace('prototype.html', 'dot.html'));
    expectMatch('同色單像素', await check(dotted, framed, dotHost));
    const tiny = await check(dotted.replace('10,20,30', '10,20,31'), framed, dotHost);
    if (tiny.status !== 'FAIL' || !tiny.differences.some(d => d.property === 'background-color') ||
        tiny.prototype.visualHash === tiny.implementation.visualHash) failures.push('單一像素色階未攔截');
    // 保留診斷時的單因子對照，所有組合都要嚴格通過。
    for (const [name, css] of [
      ['只隔離外距', 'main{display:flow-root}'], ['只設白底', 'main{background:white}'],
      ['標題上距整數', 'h2{margin-top:20px}'], ['標題上距半像素', 'h2{margin-top:19.5px}'],
      ['整數行高', 'main,button{line-height:32px}'], ['隱去文字墨色', '*{color:transparent}'],
    ]) {
      const control = html.replace('<style>', '<style>' + css);
      fixture('control', control);
      const url = fixture('control-host', embed.replace('prototype.html', 'control.html'));
      expectMatch(name, await check(control.replace(title, wrapped), framed, url));
    }
    const light = '<!doctype html><meta charset=utf-8><main class="done" style="color:red;padding:16px">' +
      '<h2 style="position:relative;left:0px;width:100px;height:40px;margin:0">清單</h2></main>';
    fixture('light', light);
    const lightFrame = embed.replace('prototype.html', 'light.html');
    const lightHost = fixture('light-host', lightFrame);
    const shift = { ...framed, tolerance: { x: 1 } };
    expectMatch('跨框規格內位移', await check(light.replace('left:0', 'left:1'), shift, lightHost));
    if ((await check(light.replace('left:0', 'left:2'), shift, lightHost)).status === 'PASS') failures.push('跨框超出位移');
    const dark = light.replace('<main', '<style>html{color-scheme:dark}</style><main');
    for (const [label, outcome] of [
      ['深色實作', await check(dark, framed, lightHost)],
      ['深色原型', await check(lightFrame, { implementation: framed.prototype }, fixture('dark', dark))],
      ['深色外框', await check(light, framed, fixture('dark-host', lightFrame.replace('body{', 'html{color-scheme:dark}body{')))],
    ]) {
      if (outcome.status === 'PASS') failures.push(label + '畫布差異未攔截');
    }
    // 單側明示不透明背景與透明畫布的合成語意不同，保留待確認。
    for (const row of [
      await check(light.replace('<main', '<style>body{background:white}</style><main'), framed, lightHost),
      await check(light, framed, fixture('white-host', lightFrame.replace('body{', 'body{background:white;'))),
    ]) {
      if (!row.differences.some(d => d.property === 'visualHash')) failures.push('單側白底未保留透明度差異');
    }
    const privatePage = light.replace('</main>', '<div class="private" style="height:32px;width:100px">遮罩</div></main>');
    fixture('private', privatePage);
    const urls = { prototype: fixture('mask-host', embed.replace('prototype.html', 'private.html')),
      implementation: fixture('mask-actual', privatePage) };
    const masked = { ...side, masks: ['.private'] };
    for (const selector of ['.private', '.missing']) {
      const output = mkdtempSync(join(root, 'cross-mask-'));
      const pair = { ...spec, prototype: { ...framed.prototype, masks: [selector] }, implementation: masked };
      const [row] = (await compareDesign(browser, [pair], urls, output, 'fixture')).results;
      if (selector === '.missing') {
        assert.equal(row.status, 'INCOMPLETE');
        assert.deepEqual(readdirSync(output), []);
        continue;
      }
      assert.equal(row.status, 'PASS');
      const viewer = await browser.newPage();
      try {
        for (const data of [row.prototype, row.implementation]) {
          const box = data.elements.find(e => e.masked).box;
          await assertBlackMask(viewer, output, data, box);
        }
      } finally { await viewer.close(); }
    }
    assert.deepEqual(failures, [], failures.join('；'));
  });
  await t.test('嵌入頁重複標題及說明攔下整體', async () => {
    const implementation = fixture('embedded', html + html.slice(html.indexOf('<main')).replace('main class', 'main id="tab" class').replace(title, title + title));
    const report = await compareDesign(browser, [
      spec,
      { ...spec, id: 'UI-02', screen: '頁籤', implementation: { region: '#tab', ready: '#tab' } },
    ], { prototype, implementation: prototype, 'UI-02': { implementation } });
    assert.equal(report.results[0].status, 'PASS');
    assert.equal(report.status, 'FAIL');
    assert.deepEqual(report.results[1].differences.filter(d => d.kind === '重複').map(d => d.actual.text), ['清單', '可選條件']);
  });
  await t.test('逐項比對順序、字級、邊框、間距、位置', async () => {
    const result = await check(html.replace(controls, '<button>有效</button><button>全部</button>')
      .replace('16px', '18px').replace('1px', '3px').replace('8px', '20px'));
    for (const key of ['font-size', 'border-top-width', 'column-gap'])
      assert.ok(result.differences.some(d => d.property === key), key);
    for (const kind of ['順序不同', '尺寸或位置不同', '樣式不同'])
      assert.ok(result.differences.some(d => d.kind === kind), kind);
  });
  await t.test('缺少、多出與改字', async () => {
    for (const [body, kind] of [[html.replace(title, ''), '缺少'], [html.replace(title, title + '<b>新增</b>'), '多出'],
      [html.replace('有效', '失效'), '文字不同']]) {
      assert.ok((await check(body)).differences.some(d => d.kind === kind));
    }
  });
  await t.test('載入、登入、區域及配對不明', async () => {
    for (const url of [prototype + '.missing', prototype + '#fragment', fixture('login', html + '<input type=password>'),
      fixture('redirect', html + '<script>location.hash="fragment"</script>'),
      fixture('missing', '<main class=done></main>'), fixture('broken', html + '<img src="absent.png">')])
      assert.equal((await check(html, {}, url)).status, 'INCOMPLETE');
    const ambiguous = html.replace(controls, '<button style="position:absolute">同</button>'.repeat(2));
    assert.equal((await check(ambiguous, {}, fixture('ambiguous', ambiguous))).status, 'INCOMPLETE');
  });
  await t.test('按鈕內層文字及輸入值也要核對', async () => {
    const nested = html.replace('全部', '<span>全部</span>').replace('</main>', '<input placeholder="名稱" value="甲"></main>');
    const url = fixture('nested', nested);
    assert.equal((await check(nested.replace('<span>', '<span style="color:blue">'), {}, url)).status, 'FAIL');
    assert.equal((await check(nested.replace('甲', '乙'), {}, url)).status, 'FAIL');
    assert.equal((await check(html.replace('全部', '<span>全部</span>'))).status, 'PASS');
  });
  await t.test('核准排除只影響指定文字', async () => {
    const dynamic = html.replace('12', '13');
    const exclusions = [{ prototype: 'span', implementation: 'span', reason: '筆數', approval: '核准紀錄甲' }];
    assert.equal((await check(dynamic)).status, 'FAIL');
    assert.equal((await check(dynamic, { exclusions })).status, 'PASS');
    assert.equal((await check(dynamic.replace('清單', '列表'), { exclusions })).status, 'FAIL');
    assert.notEqual((await check(dynamic, { exclusions: [{ ...exclusions[0], approval: '' }] })).status, 'PASS');
  });
});

test('拒絕含查詢參數的稿件識別且不回顯', async () => {
  const { compareDesign } = await import('../scripts/lib/design-diff.mjs');
  const report = await compareDesign(null, [{ ...spec, source: 'mock.html' + String.fromCharCode(63) + 'private' }], {});
  assert.equal(report.status, 'INCOMPLETE');
  assert.ok(!JSON.stringify(report).includes('private'));
});
