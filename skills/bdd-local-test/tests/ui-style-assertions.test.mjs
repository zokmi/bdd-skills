import test from 'node:test';
import assert from 'node:assert/strict';
import { assessStyles, measureStyles } from '../scripts/lib/ui-style-assertions.mjs';

const rules = [
  { property: 'font-size', expected: '16px' },
  { property: 'border-left-color', expected: '#abc' },
  { property: 'gap-x', expected: '8px', tolerance: 0.5, from: '#first' },
];

test('逐項核對色值與允許的實際距離，缺測不得通過', () => {
  const values = ['16px', 'rgb(170, 187, 204)', '8.5px'];
  assert.equal(assessStyles(rules, values).status, 'PASS');
  assert.equal(assessStyles(rules, values.slice(0, 2)).status, 'INCOMPLETE');
  assert.equal(assessStyles(rules, []).status, 'INCOMPLETE');
  const result = assessStyles(rules, ['14px', null, '8.51px']);
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(result.checks.map(item => item.status), ['FAIL', 'INCOMPLETE', 'FAIL']);
  assert.equal(result.checks[0].actual, '14px');
});

test('空規格、非法容差及單位不符不能誤判', () => {
  assert.throws(() => assessStyles([], []));
  for (const tolerance of [-1, Infinity, '1']) {
    assert.throws(() => assessStyles([{ ...rules[2], tolerance }], ['8px']));
  }
  assert.equal(assessStyles([rules[2]], ['8em']).status, 'FAIL');
  assert.equal(assessStyles([rules[1]], ['rgba(170, 187, 204, 0)']).status, 'FAIL');
});

test('Chrome 在文字不變時抓出覆寫、無框、間距及手機版差異', {
  skip: !process.env.BDD_STYLE_PLAYWRIGHT,
}, async () => {
  const { chromium } = await import(process.env.BDD_STYLE_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>
      body { display:flex; gap:8px }
      button { font-size:16px; border:1px solid #abc; padding:16px }
      button:hover { padding:20px }
      @media(max-width:500px) { button { font-size:12px } }
      </style><span id="first">前</span><button>報名</button>`);
    const specs = [...rules, { property:'border-left-width', expected:'1px' },
      { property:'padding-left', expected:'16px' }];
    /** 同一組規格重新量測目前畫面。 */
    const read = async (selector = 'button') =>
      assessStyles(specs, await page.evaluate(measureStyles, { selector, rules: specs }));
    assert.equal((await read()).status, 'PASS');
    assert.equal((await read('span,button')).status, 'INCOMPLETE');
    await page.hover('button');
    assert.equal((await read()).checks[4].actual, '20px');
    await page.setViewportSize({ width:390, height:800 });
    assert.equal((await read()).checks[0].status, 'FAIL');
    await page.addStyleTag({ content:'button { font-size:14px !important; border:none; padding:8px !important } body { gap:10px }' });
    assert.equal(await page.textContent('button'), '報名');
    const result = await read();
    assert.deepEqual(result.checks.map(row => row.actual), ['14px','rgb(0, 0, 0)','10px','0px','8px']);
    assert.equal(result.status, 'FAIL');
  } finally {
    await browser.close();
  }
});
