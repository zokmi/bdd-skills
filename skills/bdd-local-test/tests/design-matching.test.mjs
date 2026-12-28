import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareRegions, translation } from '../scripts/lib/design-matching.mjs';

const box = { x: 0, y: 0, width: 200, height: 24 };
const root = { role: 'group', locator: ':scope', text: '', level: 0, depth: 0, control: '', excluded: false,
  box, style: { 'column-gap': 'normal' } };
const group = { ...root, locator: ':scope > :nth-child(1)', depth: 1, style: { 'column-gap': '8px' } };
const button = { ...group, role: 'button', text: '顯示' };

/** 建立同一個按鈕、子字行及相鄰按鈕的座標。 */
function translated(dx, dy, child = {}, sibling = {}, parent = {}) {
  const outer = { ...box, x: 5 + dx, y: 5 + dy, ...parent };
  const inner = { x: 10 + dx, y: 8 + dy, width: 35, height: 16, ...child };
  return { offset: { x: 0, y: 0 }, elements: [
    { ...root, box: { ...box, width: 400, height: 100 }, order: 0 },
    { ...button, box: outer, order: 1 },
    { ...button, role: 'text', box: inner, depth: 2, order: 2 },
    { ...button, box: { ...box, y: 50, ...sibling }, order: 3 },
  ] };
}

for (const [dx, dy] of [[1, 0], [-1, 0], [0, 2], [0, -2]]) {
  test('整框及子文字單軸平移 ' + [dx, dy], () => {
    const shift = translation(translated(0, 0), translated(dx, dy));
    assert.equal(shift.dx, dx);
    assert.equal(shift.dy, dy);
    assert.equal(shift.w, box.width + Math.abs(dx));
    assert.equal(shift.h, box.height + Math.abs(dy));
  });
}
for (const [name, params] of [
  ['靜止', [0, 0]], ['斜移', [1, 1]], ['小數', [0.5, 0]], ['字行單獨移動', [0, 0, { x: 11 }]],
  ['子項未動', [1, 0, { x: 10 }]], ['子項反向', [1, 0, { x: 9 }]], ['子項變寬', [1, 0, { width: 40 }]],
  ['外框變高', [1, 0, {}, {}, { height: 25 }]], ['同層也移動', [1, 0, {}, { x: 1 }]],
]) {
  test('禁止以整框平移核銷' + name, () => {
    assert.equal(translation(translated(0, 0), translated(...params)), undefined);
  });
}

test('外溢的子項即使同向等距也不能套用外框平移', () => {
  assert.equal(translation(translated(0, 0, { width: 210 }), translated(1, 0, { width: 210 })), undefined);
});

/** 以擷取順序產生量測，避免把測試陣列索引當作元素身分。 */
function compare(expected, actual, tolerance) {
  const region = elements => ({ elements: [root, ...elements].map((element, order) => ({ ...element, order })) });
  return compareRegions({ id: 'UI-01', tolerance }, region(expected), region(actual));
}

test('後續審查：同容器重複字行移一列須待確認，不得宣稱換序或首尾跨列位移', () => {
  const lines = start => [0, 1, 2].map(i => ({ ...group, role: 'text', text: '無',
    box: { ...box, y: (start + i) * 24 }, locator: 'div:nth-child(' + (i + 1) + ')' }));
  assert.equal(compare(lines(0), lines(0)).status, 'PASS');
  for (const delta of [-1, 1]) {
    const report = compare(lines(0), lines(delta));
    assert.equal(report.status, 'INCOMPLETE');
    assert.ok(report.differences.some(d => d.kind === '待確認'));
    assert.ok(!report.differences.some(d => d.kind === '順序不同' || d.property === 'y'));
  }
});

test('組合邊界：已知父層整組移動不得讓重複文字跨容器換序', () => {
  const rows = start => ['甲', '乙', '丙'].flatMap((text, index) => {
    const y = 24 * (start + index);
    return [{ ...button, text, box: { ...box, y } },
      { ...button, role: 'text', text: '編輯', depth: 2, box: { ...box, y: y + 2, height: 20 } }];
  });
  for (const delta of [-1, 1]) {
    const report = compare(rows(0), rows(delta));
    assert.equal(report.status, 'FAIL');
    assert.ok(report.differences.every(d => d.property === 'y'));
    assert.equal(report.differences.length, 6);
  }
});

for (const role of ['button', 'cell']) {
  test('折行契約：跨列重複 ' + role + ' 不可錯報換序', () => {
    const rows = start => ['甲', '乙', '丙'].flatMap((text, index) => {
      const y = 24 * (start + index);
      return [{ ...group, role: 'row', text, box: { ...box, y } },
        { ...button, role, text: '', depth: 2, box: { ...box, y } },
        { ...button, role: 'text', text: '編輯', depth: 3, box: { ...box, y: y + 2, height: 20 } }];
    });
    for (const delta of [-1, 1]) {
      const report = compare(rows(0), rows(delta));
      assert.notEqual(report.status, 'PASS');
      assert.ok(!report.differences.some(d => d.kind === '順序不同'));
    }
  });
}

// 透明包裝與直接子項各自覆蓋插入、刪除、真換序及原位對照。
for (const role of ['button', 'cell', 'text']) for (const wrapped of [false, true]) {
  /** 保持列高不變，移除列時讓後列移到前一列原有的座標。 */
  function rows(names) {
    return [...names].flatMap((text, i) => {
      const y = i * 24, depth = wrapped ? 3 : 2;
      const row = { ...group, role: 'row', locator: 'row-' + i, text, box: { ...box, y } };
      const elements = [row];
      if (wrapped) elements.push({ ...group, depth: 2, box: row.box, layoutOnly: true,
        style: { opacity: '1', 'background-color': 'rgba(0, 0, 0, 0)', 'background-image': 'none', 'box-shadow': 'none',
          'border-top-width': '0px', 'border-right-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px' } });
      if (role !== 'text') elements.push({ ...row, role, depth, text: '', locator: role + '-' + i });
      elements.push({ ...row, role: 'text', depth: role === 'text' ? depth : depth + 1,
        text: '編輯', locator: 'text-' + i, box: { ...box, y: y + 2, height: 20 } });
      return elements;
    });
  }
  const all = '甲乙丙';
  const cases = [['原位', all, all], ['換序', all, '乙甲丙']];
  for (const [at, rest] of [['首', '乙丙'], ['中', '甲丙'], ['末', '甲乙']]) {
    cases.push(['刪除' + at, all, rest], ['插入' + at, rest, all]);
  }
  for (const [name, before, after] of cases) {
    test('重複列配對：' + role + (wrapped ? '透明層' : '直接') + name, () => {
      const result = compare(rows(before), rows(after));
      assert.equal(result.status === 'PASS', name === '原位');
      const kinds = result.differences.map(item => item.kind);
      assert.equal(kinds.includes('順序不同'), name === '換序');
      if (name.startsWith('刪除')) assert.ok(kinds.includes('缺少'));
      if (name.startsWith('插入')) assert.ok(kinds.includes('多出'));
    });
  }
}

test('後續審查：同名兄弟無相鄰幾何證據不得補配', () => {
  const shifted = x => ({ ...button, box: { ...box, x } });
  assert.equal(compare([button, shifted(210)], [button, shifted(270)]).status, 'INCOMPLETE');
});

test('同起點同尺寸的根節點及巢狀容器依深度配對，仍核對各層樣式', () => {
  const nested = { ...group, depth: 2, locator: group.locator + ' > :nth-child(1)' };
  const expected = [group, nested, { ...button, depth: 3 }];
  assert.equal(compare(expected, expected).status, 'PASS');
  const actual = [group, { ...nested, style: { 'column-gap': '12px' } }, expected[2]];
  const result = compare(expected, actual);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.differences[0].implementation.locator, nested.locator);
});

// 文字在控制項前後都可能出現，圖示按鈕也未必有獨立字行。
for (const side of ['前', '後']) {
  /** 產生同一層級的多列，控制項只可借用同列可辨識的文字來消歧。 */
  function flat(names, offset = 0) {
    return [...names].flatMap((name, i) => {
      const y = offset + i * 28;
      const label = { ...button, role: 'text', text: name, box: { ...box, x: 0, width: 42, y } };
      const edit = { ...button, text: '編輯', box: { ...box, x: 58, width: 50, y } };
      return side === '前' ? [label, edit] : [edit, label];
    });
  }
  const all = flat('甲乙丙');
  for (const [name, a, b] of [['同位', all, all], ['真換序', all, flat('乙甲丙')],
    ['刪首', all, flat('乙丙')], ['刪中', all, flat('甲丙')], ['刪末', all, flat('甲乙')],
    ['插首', flat('乙丙'), all], ['插中', flat('甲丙'), all], ['插末', flat('甲乙'), all],
    ['上移', flat('甲乙丙', 28), all], ['下移', all, flat('甲乙丙', 28)]]) {
    test('平面列配對：標籤在' + side + name, () => {
      const result = compare(a, b);
      assert.equal(result.status === 'PASS', name === '同位');
      assert.equal(result.differences.some(d => d.kind === '順序不同'), name === '真換序');
    });
  }
}

test('同位同層有唯一尺寸才配對，同位雙按鈕不得依序號猜測', () => {
  const small = { ...button, box: { ...box, width: 80 } };
  assert.equal(compare([button, small], [button, small]).status, 'PASS');
  assert.equal(compare([button, button], [button, button]).status, 'INCOMPLETE');
});

test('同名按鈕依規格座標容差消歧，容差範圍重疊則不得猜測', () => {
  const at = x => ({ ...button, box: { ...box, x } });
  const left = [at(10), at(20)], right = [at(10.5), at(20.5)];
  assert.notEqual(compare(left, right).status, 'PASS');
  assert.equal(compare(left, right, { x: 0.5 }).status, 'PASS');
  assert.equal(compare(left, right, { x: 11 }).status, 'INCOMPLETE');
});

test('容差只套用於 px，normal 仍精確比對，拒絕非法容差', () => {
  const gap = value => ({ ...group, style: { 'column-gap': value } });
  const tolerance = { 'column-gap': 1 };
  assert.equal(compare([gap('8px')], [gap('9px')], tolerance).status, 'PASS');
  assert.equal(compare([gap('normal')], [gap('0px')], tolerance).status, 'FAIL');
  for (const value of [-1, NaN, Infinity, '2']) {
    assert.throws(() => compare([], [], { 'column-gap': value }), TypeError);
  }
});

test('僅忽略無對應的透明排版包裝，子項幾何及可見裝飾仍須一致', () => {
  const wrapper = { ...group, layoutOnly: true, style: { ...group.style, opacity: '1',
    'background-color': 'rgba(0, 0, 0, 0)', 'background-image': 'none', 'box-shadow': 'none',
    'border-top-width': '0px', 'border-right-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px' } };
  const child = { ...button, depth: 2 };
  assert.equal(compare([button], [wrapper, child]).status, 'PASS');
  assert.equal(compare([wrapper, child], [button]).status, 'PASS');
  // 文字即使同名，也不能用多出的一層透明排版包裝否決原本唯一的同位對應。
  const plain = [0, 30].map(y => ({ ...button, role: 'text', box: { ...box, y } }));
  const nested = [wrapper, ...plain.map(line => ({ ...line, depth: 2 }))];
  assert.equal(compare(plain, nested).status, 'PASS');
  assert.equal(compare(nested, plain).status, 'PASS');
  assert.equal(compare([button], [group, child]).status, 'FAIL');
  assert.equal(compare([button], [{ ...wrapper, role: 'checkbox' }, child]).status, 'FAIL');
  assert.equal(compare([button], [{ ...wrapper, style: { ...wrapper.style, 'border-top-width': '2px' } }, child]).status, 'FAIL');
  assert.equal(compare([button], [wrapper, { ...child, box: { ...box, x: 1 } }]).status, 'FAIL');
  const changed = { ...wrapper, style: { ...wrapper.style, 'column-gap': '20px' } };
  assert.equal(compare([wrapper, child], [changed, child]).status, 'FAIL');
});

test('相同文字的控制項狀態不同會列入差異', () => {
  const result = compare([button], [{ ...button, control: 'disabled' }]);
  assert.equal(result.status, 'FAIL');
  assert.equal(result.differences[0].kind, '狀態不同');
});
