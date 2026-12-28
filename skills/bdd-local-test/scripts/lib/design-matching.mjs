import { assessStyles } from './ui-style-assertions.mjs';
import { isDeepStrictEqual } from 'node:util';

/** 檢查所有容差，即使該次量測剛好沒有可套用的 px 值。 */
function validateTolerance(tolerance) {
  if (!tolerance || typeof tolerance !== 'object' || Array.isArray(tolerance) ||
      Object.values(tolerance).some(value => !Number.isFinite(value) || value < 0)) {
    throw new TypeError('容差須為各屬性對應的有限非負數');
  }
}

/** 根節點依區域對應，其他同名項只以規格允許的同位、尺寸與容器層級消歧。 */
function uniqueMatch(source, pool, strict, tolerance, labels) {
  const candidates = [...pool].filter(other =>
    (source.depth === 0) === (other.depth === 0) &&
    source.role === other.role && source.excluded === other.excluded &&
    (!source.excluded || source.exclusionIndex === other.exclusionIndex) &&
    (!strict || source.excluded || labels.get(source) === labels.get(other)));
  if (candidates.length < 2) return candidates[0];
  const near = (other, key) => Math.abs(source.box[key] - other.box[key]) <= (tolerance[key] ?? 0);
  const aligned = candidates.filter(other => near(other, 'x') && near(other, 'y'));
  if (aligned.length < 2) return aligned[0];
  const sized = aligned.filter(other => near(other, 'width') && near(other, 'height'));
  if (sized.length === 1) return sized[0];
  if (source.role === 'group') {
    // 僅用於同框排版包裝消歧，避免外層格線搶走原有容器。
    if (sized.some(isWrapper)) {
      const sameStyle = sized.filter(other => isDeepStrictEqual(other.style, source.style));
      if (sameStyle.length === 1) return sameStyle[0];
    }
    const sameDepth = (sized.length ? sized : aligned).filter(other => source.depth === other.depth);
    if (sameDepth.length === 1) return sameDepth[0];
  }
}

/** 僅略過無文字、無狀態、無可見裝飾的額外排版包裝，不能略過控制項或區域本身。 */
function isWrapper(element) {
  const { role, locator, text, control, style, layoutOnly, depth } = element;
  return layoutOnly === true && role === 'group' && locator !== ':scope' && depth > 0 &&
    !text && !control && !element.excluded && style.opacity === '1' &&
    style['background-color'] === 'rgba(0, 0, 0, 0)' && style['background-image'] === 'none' &&
    style['box-shadow'] === 'none' &&
    ['top', 'right', 'bottom', 'left'].every(side => style['border-' + side + '-width'] === '0px');
}

/** 同名按鈕被前一顆寬度變化推動時，兩邊須有已配對的同列錨點且間距不變。 */
function followsResize(a, b, pairs, parents) {
  if (a.role !== 'button' || a.box.y !== b.box.y || a.box.width !== b.box.width || a.box.height !== b.box.height ||
      !parents.get(a) || !parents.get(b) || pairs.get(parents.get(a)) !== parents.get(b)) return false;
  for (const [from, to] of pairs) {
    if (from.role !== 'button' || parents.get(from) !== parents.get(a) || parents.get(to) !== parents.get(b) ||
        from.box.y !== a.box.y || to.box.y !== b.box.y || from.box.x !== to.box.x ||
        from.box.width === to.box.width) continue;
    const gap = a.box.x - from.box.x - from.box.width;
    if (gap >= 0 && gap === b.box.x - to.box.x - to.box.width) return true;
  }
  return false;
}

/** 同文優先，再比對改字。每輪只採認雙向唯一，不以順序猜測同位元素。 */
function pairElements(left, right, tolerance) {
  const expected = new Set(left), actual = new Set(right), pairs = new Map();
  // 容器只借用已去識別的後代文字消歧，不重複回報相同字行，也不以 DOM 路徑配對。
  const labels = new Map(), parents = new Map(), repeated = new Set();
  for (const list of [left, right]) {
    const stack = [];
    const first = new Map();
    for (const [index, item] of list.entries()) {
      while (stack.length && stack.at(-1).depth >= item.depth) stack.pop();
      parents.set(item, stack.at(-1));
      stack.push(item);
      const parts = [item.text];
      for (let i = index + 1; i < list.length && list[i].depth > item.depth; i++) {
        if (list[i].text) parts.push(list[i].text);
      }
      labels.set(item, JSON.stringify(parts));
      const key = item.role + ':' + labels.get(item);
      if (first.has(key)) {
        repeated.add(first.get(key));
        repeated.add(item);
      } else first.set(key, item);
    }
  }
  /** 比對重複項時，無語意的透明排版層不改變歸屬。 */
  function ownerOf(item) {
    let owner = parents.get(item);
    while (owner && isWrapper(owner)) owner = parents.get(owner);
    return owner;
  }
  for (const strict of [true, false]) {
    for (const a of expected) {
      const b = uniqueMatch(a, actual, strict, tolerance, labels);
      if (!b || uniqueMatch(b, expected, strict, tolerance, labels) !== a) continue;
      // 擷取順序是父層在前。刪列時不能越過未配對的列，借用共同祖先去配對同座標的下一列。
      if (!a.excluded && (repeated.has(a) || repeated.has(b))) {
        const x = ownerOf(a), y = ownerOf(b);
        if ((x || y) && (!x || !y || pairs.get(x) !== y)) continue;
      }
      const moved = ['x', 'y'].some(key => Math.abs(a.box[key] - b.box[key]) > (tolerance[key] ?? 0));
      if (moved && !a.excluded) {
        // 配對池縮小後只剩一對，不代表原本重複的標籤已有唯一對應。
        if (strict && (repeated.has(a) || repeated.has(b)) && !followsResize(a, b, pairs, parents)) continue;
        if (!strict && (left.filter(e => e.role === a.role).length > 1 ||
            right.filter(e => e.role === b.role).length > 1)) continue;
      }
      pairs.set(a, b);
      expected.delete(a);
      actual.delete(b);
    }
  }
  // 置中或靠右改字時起點也會改變。僅在已配對容器內兩側各剩唯一字行時採認。
  /** 僅找此容器直屬且尚未配對的非排除文字。 */
  const remainingText = (pool, parent) => [...pool].filter(item =>
    item.role === 'text' && !item.excluded && parents.get(item) === parent);
  for (const [a, b] of pairs) {
    if (a.role === 'text') continue;
    const from = remainingText(expected, a), to = remainingText(actual, b);
    if (from.length !== 1 || to.length !== 1) continue;
    if (from[0].text === to[0].text && (remainingText(left, a).length !== 1 ||
        remainingText(right, b).length !== 1)) continue;
    pairs.set(from[0], to[0]);
    expected.delete(from[0]);
    actual.delete(to[0]);
  }
  // 雙側都剩容器時保留待確認，不以包裝層規則略過無法配對的間距。
  for (const [remaining, opposite] of [[expected, actual], [actual, expected]]) {
    if (![...opposite].some(e => e.role === 'group')) {
      for (const element of remaining) if (isWrapper(element)) remaining.delete(element);
    }
  }
  // 普通 div 沒有列角色，同位的重複項可能已換列。用不重複的同文項核對相對次序，
  // 交叉時撤回該配對，保留確實可辨識的缺項、增項與換序。
  const anchors = [...pairs].filter(([a, b]) => a.text && !a.excluded &&
    !repeated.has(a) && !repeated.has(b) && labels.get(a) === labels.get(b));
  const uncertain = [];
  for (const [a, b] of pairs) {
    if (a.excluded || !(repeated.has(a) || repeated.has(b))) continue;
    if (anchors.some(([x, y]) => (x.order < a.order) !== (y.order < b.order))) {
      pairs.delete(a);
      uncertain.push(a);
    }
  }
  return { expected, actual, pairs, uncertain };
}

/** 僅支援一個等尺寸方框沿單軸整像素平移，其他變化保留待確認。 */
export function translation(left, right) {
  if (left.elements.length !== right.elements.length) return;
  const moved = left.elements.filter(({ box }, i) =>
    ['x', 'y', 'width', 'height'].some(k => box[k] !== right.elements[i].box[k]));
  if (!moved.length || moved[0].role === 'text') return;
  const a = moved[0].box, b = right.elements[moved[0].order].box;
  const dx = b.x - a.x, dy = b.y - a.y;
  // 同一外框內的後代必須全部等距平移。以正規化層級檢查兩側，禁止併入其他移動區塊。
  for (let i = moved[0].order + 1; i < left.elements.length; i++) {
    const before = left.elements[i], after = right.elements[i];
    const inside = before.depth > moved[0].depth;
    if (inside !== (after.depth > right.elements[moved[0].order].depth)) return;
    if (!inside) {
      if (moved.at(-1).order >= i) return;
      break;
    }
    const p = before.box, q = after.box;
    if (p.x < a.x || p.y < a.y || p.x + p.width > a.x + a.width || p.y + p.height > a.y + a.height ||
        p.width !== q.width || p.height !== q.height || q.x - p.x !== dx || q.y - p.y !== dy) return;
  }
  if (a.width !== b.width || a.height !== b.height || (dx && dy) || (!dx && !dy) ||
    ![a.width, a.height, dx, dy].every(Number.isSafeInteger) ||
    !['x', 'y'].every(k => left.offset?.[k] >= 0 && left.offset[k] < 1 && left.offset[k] === right.offset?.[k])) return;
  return { dx, dy, x: Math.round(Math.min(a.x, b.x) + left.offset.x),
    y: Math.round(Math.min(a.y, b.y) + left.offset.y),
    w: a.width + Math.abs(dx), h: a.height + Math.abs(dy) };
}

/** 只接受指定軸容差內且整張對齊位圖摘要一致的量測。 */
function aligned(left, right, tolerance) {
  const shift = translation(left, right);
  return shift && Math.abs(shift.dx) <= (tolerance.x ?? 0) && Math.abs(shift.dy) <= (tolerance.y ?? 0) &&
    /^[a-f0-9]{64}$/.test(left.alignment?.hash) && left.alignment.hash === right.alignment?.hash &&
    Object.entries(shift).every(([k, v]) => left.alignment[k] === v && right.alignment[k] === v);
}

/** 只有整段已確定不同時才細分片段。拆合本身不作為判定依據。 */
function fragmentChange(before, after) {
  if (![before, after].every(parts => Array.isArray(parts) && parts.length &&
    parts.every(part => typeof part === 'string' && /^[a-f0-9]{64}$/.test(part)))) return;
  if (before.length === after.length) {
    if (!isDeepStrictEqual(before, after) && isDeepStrictEqual([...before].sort(), [...after].sort())) return '順序不同';
    return;
  }
  const added = after.length > before.length;
  const [short, long] = added ? [before, after] : [after, before];
  let cursor = 0, duplicate = false;
  const known = new Set(short);
  for (const part of long) {
    if (part === short[cursor]) cursor++;
    else if (known.has(part)) duplicate = true;
  }
  if (cursor === short.length) return added ? (duplicate ? '重複' : '多出') : '缺少';
}

/** 從兩側正規化量測重算逐項差異，保留定位與截圖索引。 */
export function compareRegions(spec, prototype, implementation) {
  const differences = [];
  let incomplete = false;
  /** 差異值與元素定位分開保存，方便定位最小修正範圍。 */
  function record(kind, a, b, property, expected = a, actual = b) {
    differences.push({ id: spec.id, kind, property, expected, actual,
      prototype: { locator: a?.locator, screenshot: prototype.screenshot },
      implementation: { locator: b?.locator, screenshot: implementation.screenshot } });
    if (kind === '待確認') incomplete = true;
  }
  const left = prototype.elements, right = implementation.elements;
  if (!left.length || !right.length) return { status: 'INCOMPLETE', differences };
  const { tolerance = {} } = spec;
  validateTolerance(tolerance);
  const { expected, actual, pairs, uncertain } = pairElements(left, right, tolerance);
  for (const a of uncertain) record('待確認', a, null, 'order');
  for (const a of expected) {
    const ambiguous = [...actual].some(b => a.role === b.role);
    record(ambiguous ? '待確認' : '缺少', a, null);
  }
  for (const b of actual) {
    const duplicate = !!b.text && left.some(a => a.role === b.role && a.text === b.text);
    const ambiguous = [...expected].some(a => a.role === b.role);
    record(ambiguous ? '待確認' : duplicate ? '重複' : '多出', null, b);
  }
  const ordered = left.filter(a => pairs.has(a));
  const indices = ordered.map(a => pairs.get(a).order).sort((a, b) => a - b);
  for (const [index, a] of ordered.entries()) {
    const b = pairs.get(a);
    if (indices[index] !== b.order) record('順序不同', a, b, 'order', a.order, b.order);
    if (a.level !== b.level) record('樣式不同', a, b, 'level', a.level, b.level);
    if (a.control !== b.control) record('狀態不同', a, b, 'control', a.control, b.control);
    // 變化可能在其他區塊。僅以同一輪的算繪字串摘要和等價字行免報零寬空白，
    // 仍分開核對所有樣式、位置及整圖，不用局部證據放行像素差異。
    const sameRendering = a.role === 'text' && /^[a-f0-9]{64}$/.test(a.painted) && a.painted === b.painted &&
      ((!!prototype.visualHash && prototype.visualHash === implementation.visualHash) ||
        (isDeepStrictEqual(a.box, b.box) && isDeepStrictEqual(a.style, b.style)));
    if (!a.excluded && a.text !== b.text && !sameRendering) {
      record('文字不同', a, b, 'text', a.text, b.text);
      const detail = fragmentChange(a.fragments, b.fragments);
      if (detail) record(detail, a, b, 'fragments', a.text, b.text);
    }
    for (const [group, kind] of [['style', '樣式不同'], ['box', '尺寸或位置不同']]) {
      const keys = Object.keys(a[group]);
      const value = (element, key) => group === 'box' ? element.box[key] + 'px' : element.style[key];
      const rules = keys.map(property => {
        const expected = value(a, property);
        return { property, expected, tolerance: /^-?(?:\d+|\d*\.\d+)px$/.test(expected) ? tolerance[property] : undefined };
      });
      const { checks } = assessStyles(rules, keys.map(key => value(b, key)));
      for (const check of checks) {
        if (check.status !== 'PASS') record(check.status === 'FAIL' ? kind : '待確認', a, b,
          check.property, check.expected, check.actual);
      }
    }
  }
  if (!differences.length && prototype.visualHash !== implementation.visualHash &&
      !aligned(prototype, implementation, tolerance)) {
    record('待確認', left[0], right[0], 'visualHash', prototype.visualHash, implementation.visualHash);
  }
  return { status: incomplete ? 'INCOMPLETE' : differences.length ? 'FAIL' : 'PASS', differences };
}
