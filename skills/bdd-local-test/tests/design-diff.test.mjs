import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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

test('本機 HTML 區域驗收', { skip: !process.env.BDD_STYLE_PLAYWRIGHT }, async t => {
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
    ['區塊連結', '<a href="x">甲</a>', '<a href="x"><div>甲</div></a>'],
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
      /** 阻止標題外距折疊，讓截圖邊界落在整像素，避免截入一列外層底色。 */
      const page = body => name.startsWith('複審')
        ? '<!doctype html><meta charset=utf-8><main class="done" style="display:flow-root">' + body + '</main>'
        : html.replace('<main ', '<main style="background:white;display:flow-root;height:300px" ').replace(controls,
        '<table><tr><td>' + body + '</td></tr></table>');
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
      assert.equal(report.status, 'PASS', JSON.stringify(report.differences.slice(0, 2)));
    }
  });
  /** 獨立量測含文字控制項，保留另一段文字以驗證配對範圍。 */
  async function textCase(before, after, changes = {}) {
    const page = '<!doctype html><meta charset=utf-8><main class="done" style="padding:16px"><div>其他</div>';
    return check(page + after + '</main>', changes, fixture('text-case', page + before + '</main>'));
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
    assert.equal((await check(html)).status, 'PASS');
    const frame = fixture('frame', '<iframe width=800 height=600 src="prototype.html"></iframe>');
    assert.equal((await check(html.replace(title, '<div class="other">' + title + '</div>'),
      { prototype: { ...side, frame: 'iframe' } }, frame)).status, 'PASS');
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
