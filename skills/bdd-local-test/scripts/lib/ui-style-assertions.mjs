/**
 * 在 Playwright page.evaluate 中一次量測同一元素，依規格順序回傳實際值。
 * @param {object} input 量測設定
 * @param {string} input.selector 唯一目標的 CSS 選擇器
 * @param {Array} input.rules CSS 屬性或相對於 from 元素的水平／垂直距離
 */
export function measureStyles({ selector, rules }) {
  /** 排除多筆、隱藏及無可量測區域的目標。 */
  function visibleTarget(query) {
    if (!query) return null;
    const matches = document.querySelectorAll(query);
    if (matches.length !== 1) return null;
    const element = matches[0];
    const box = element.getBoundingClientRect();
    return box.width && box.height && element.checkVisibility({
      opacityProperty: true, visibilityProperty: true,
    }) ? element : null;
  }

  const target = visibleTarget(selector);
  if (!target) return rules.map(() => null);
  const style = getComputedStyle(target);
  const box = target.getBoundingClientRect();
  return rules.map(({ property, from }) => {
    if (property === 'gap-x' || property === 'gap-y') {
      const anchor = visibleTarget(from);
      if (!anchor || anchor === target) return null;
      const origin = anchor.getBoundingClientRect();
      const distance = property === 'gap-x' ? box.left - origin.right : box.top - origin.bottom;
      return distance + 'px';
    }
    return style.getPropertyValue(property).trim() || null;
  });
}

/**
 * 逐項核對同一批量測，保留缺測與差異。可直接序列化至 Playwright CLI。
 * @param {Array<{property:string,expected:string,tolerance?:number,from?:string}>} rules 屬性、預期字串、容許像素誤差與參考元素
 * @param {Array<string|null>} values 依相同順序取得的計算值，缺測填 null
 */
export function assessStyles(rules, values) {
  /** 將不透明的短／長 HEX 色值轉為瀏覽器 RGB 表示法。 */
  function normalize(value) {
    if (!/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value)) return value;
    const hex = value.length === 4 ? value.slice(1).replace(/./g, '$&$&') : value.slice(1);
    return 'rgb(' + hex.match(/../g).map(pair => parseInt(pair, 16)).join(', ') + ')';
  }

  if (!Array.isArray(rules) || !rules.length || !Array.isArray(values) || values.length > rules.length) {
    throw new TypeError('需提供非空樣式規格及對應量測陣列');
  }
  const px = /^-?(?:\d+|\d*\.\d+)px$/;
  const checks = Array.from(rules, (rule, index) => {
    const { property, expected, tolerance } = rule;
    if (typeof property !== 'string' || !property.trim() || typeof expected !== 'string' || !expected.trim()) {
      throw new TypeError('屬性及預期值需為非空字串');
    }
    if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0 || !px.test(expected))) {
      throw new TypeError('容差僅限 px 規格，須為有限非負數');
    }
    const actual = values[index] ?? null;
    if (typeof actual !== 'string' || !actual.trim()) return { ...rule, actual, status: 'INCOMPLETE' };
    const matches = tolerance === undefined
      ? normalize(actual) === normalize(expected)
      : px.test(actual) && Math.abs(parseFloat(actual) - parseFloat(expected)) <= tolerance;
    return { ...rule, actual, status: matches ? 'PASS' : 'FAIL' };
  });
  const statuses = new Set(checks.map(check => check.status));
  const status = statuses.has('FAIL') ? 'FAIL' : statuses.has('INCOMPLETE') ? 'INCOMPLETE' : 'PASS';
  return { status, checks };
}
