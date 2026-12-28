import { isDeepStrictEqual } from 'node:util';
import { createHmac } from 'node:crypto';
import { sourceHash } from './design-evidence.mjs';
import { assertSafeFields, digest, protectText, restrictNetwork, safeAddress } from './design-protection.mjs';

/** 在瀏覽器內僅讀取可見節點，略過無內容、無外觀的結構包裝。 */
function snapshot(root, { exclusions, properties, publicText, masks }) {
  const origin = root.getBoundingClientRect();
  if (window !== window.top && (origin.left < 0 || origin.top < 0 ||
      origin.right > document.documentElement.clientWidth || origin.bottom > document.documentElement.clientHeight ||
      origin.right > innerWidth || origin.bottom > innerHeight)) throw Error();
  /** 區域截圖不涵蓋方框外的內容，含公開文字，不能以區域內的比對結果放行。 */
  function requireInside(box) {
    if (box.width && box.height && (box.left < origin.left || box.top < origin.top ||
      box.right > origin.right || box.bottom > origin.bottom)) throw Error();
  }
  const elements = [];
  const ignored = new Map();
  /** 文字遮罩會遮住整個方框。拒絕同區重疊、穿透點擊的浮層及祖先直接繪製的文字。 */
  function requireExposedText(node) {
    const area = node.getBoundingClientRect();
    requireInside(area);
    const overlaps = box => box.width > 0 && box.height > 0 && box.right > area.left &&
      box.left < area.right && box.bottom > area.top && box.top < area.bottom;
    const range = document.createRange();
    range.selectNodeContents(node);
    const lines = [...range.getClientRects()].filter(r => r.width && r.height);
    if (!lines.length || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) throw Error();
    for (const r of lines) {
      if (r.left < area.left || r.right > area.right || r.top < area.top || r.bottom > area.bottom ||
          document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== node) throw Error();
    }
    for (const other of root.querySelectorAll('*')) {
      if (other === node) continue;
      const style = getComputedStyle(other);
      if (style.display === 'none') continue;
      if (!other.contains(node) && [...other.getClientRects()].some(overlaps)) throw Error();
      if (style.boxShadow !== 'none' || style.textShadow !== 'none' || style.filter !== 'none' ||
        style.backdropFilter !== 'none' || style.outlineStyle !== 'none') throw Error();
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      if (node.contains(text) || !text.textContent.trim()) continue;
      range.selectNodeContents(text);
      if ([...range.getClientRects()].some(overlaps)) throw Error();
    }
  }
  for (const selector of exclusions) {
    const nodes = root.querySelectorAll(selector);
    if (nodes.length !== 1 || ignored.has(nodes[0]) || nodes[0].childElementCount ||
      !nodes[0].textContent.trim() || nodes[0].matches('input,textarea,select,svg,img,canvas')) throw Error();
    // 排除只略過字串。父層可能改變繪製而不改變子節點方框，無法證明可見性時拒絕排除。
    for (let ancestor = nodes[0]; ancestor; ancestor = ancestor.parentElement) {
      const css = getComputedStyle(ancestor);
      if (css.clipPath !== 'none' || css.clip !== 'auto' || css.transform !== 'none' ||
        css.rotate !== 'none' || css.scale !== 'none' || css.translate !== 'none' ||
        css.perspective !== 'none' || css.filter !== 'none' || css.opacity !== '1' ||
        css.mixBlendMode !== 'normal' || css.visibility !== 'visible' || css.backdropFilter !== 'none' ||
        Number(css.zIndex) < 0 || css.offsetPath !== 'none' || !['auto', 'auto 0deg'].includes(css.offsetRotate) ||
        css.webkitMaskBoxImageSource !== 'none' ||
        css.overflowX !== 'visible' || css.overflowY !== 'visible' || css.contain !== 'none') throw Error();
    }
    requireExposedText(nodes[0]);
    ignored.set(nodes[0], ignored.size);
  }
  const privateNodes = masks.flatMap(selector => [...root.querySelectorAll(selector)]);
  const roles = { button: 'button', img: 'img', svg: 'img', textarea: 'textbox',
    li: 'listitem', th: 'columnheader', td: 'cell', nav: 'navigation', ul: 'list', ol: 'list',
    table: 'table', tr: 'row', main: 'main', progress: 'progressbar', meter: 'meter', summary: 'button' };
  const knownRoles = new Set(('alert alertdialog application article banner blockquote button caption cell checkbox code ' +
    'columnheader combobox complementary contentinfo definition dialog directory document feed figure form generic grid ' +
    'gridcell group heading img link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox ' +
    'menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup ' +
    'rowheader scrollbar search searchbox separator slider spinbutton status switch tab table tablist tabpanel term textbox ' +
    'timer toolbar tooltip tree treegrid treeitem').split(' '));

  /** 不保存任意屬性值。僅量測明確的原生狀態與 ARIA 狀態。 */
  function controlState(node) {
    const state = [];
    if (node.matches('progress,meter')) {
      for (const key of ['value', 'min', 'max', 'low', 'high', 'optimum', 'position']) {
        if (Number.isFinite(node[key])) state.push(key + '=' + node[key]);
      }
    }
    if (node.matches('input')) state.push('type=' + node.type);
    if (node.matches('input:not([type=checkbox]):not([type=radio]),textarea')) state.push(node.value ? 'value' : 'placeholder');
    if (node.matches('input[type=checkbox],input[type=radio]')) state.push('checked=' + node.checked, 'mixed=' + node.indeterminate);
    if (node.matches(':disabled')) state.push('disabled');
    if (node.matches('details[open]')) state.push('open');
    if (node.matches('select')) state.push('selected=' + [...node.selectedOptions].map(option => option.index).join(','));
    for (const name of ['aria-expanded', 'aria-checked', 'aria-selected', 'aria-pressed', 'aria-disabled']) {
      const value = node.getAttribute(name);
      if (value === null) continue;
      if (!['true', 'false', 'mixed'].includes(value)) throw Error();
      state.push(name + '=' + value);
    }
    return state.join('|');
  }

  /** 使用區域內相對定位，不把 class、網址或 id 當作跨頁識別。 */
  function visit(node, locator, depth) {
    const rect = node.getBoundingClientRect();
    const css = getComputedStyle(node);
    const tag = node.localName;
    const visible = rect.width > 0 && rect.height > 0 &&
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    if (node.shadowRoot) throw Error();
    if (css.display === 'none') return;
    if (visible) requireInside(rect);
    if (css.display !== 'none' && css.visibility === 'visible') {
      for (const child of node.childNodes) {
        if (child.nodeType !== 3 || !child.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        for (const box of range.getClientRects()) {
          if (!visible && box.width && box.height) throw Error();
          requireInside(box);
        }
      }
    }
    if (css.display !== 'none' && ['::before', '::after'].some(p =>
      !['none', 'normal'].includes(getComputedStyle(node, p).content))) throw Error();
    if (visible) {
      const graphic = tag === 'svg' || tag === 'img';
      if (['canvas', 'video', 'iframe', 'object', 'embed', 'audio'].includes(tag) ||
          node.matches('input[type=image]') || /url\(|image-set\(/i.test(css.backgroundImage) ||
          css.listStyleImage !== 'none' || (css.display.includes('list-item') &&
            !['disc', 'square', 'circle', 'decimal', 'none', 'disclosure-open', 'disclosure-closed'].includes(css.listStyleType)) ||
          !['none', 'normal'].includes(getComputedStyle(node, '::marker').content)) {
        throw Error('未支援的可見內容');
      }
      const heading = /^h[1-6]$/.test(tag);
      const inputRole = tag === 'input' && ({ checkbox: 'checkbox', radio: 'radio', submit: 'button',
        reset: 'button', button: 'button', search: 'searchbox', number: 'spinbutton', range: 'slider',
        text: 'textbox', email: 'textbox', url: 'textbox', tel: 'textbox' })[node.type];
      const implicit = tag === 'a' ? (node.hasAttribute('href') ? 'link' : 'generic') :
        tag === 'select' ? (node.multiple || node.size > 1 ? 'listbox' : 'combobox') :
          tag === 'input' ? (node.list ? 'combobox' : inputRole || 'generic') : roles[tag];
      const role = node.getAttribute('role') || implicit || (heading ? 'heading' : '');
      if (role && !knownRoles.has(role)) throw Error();
      const control = controlState(node);
      const label = tag === 'select' ? (node.multiple || node.size > 1
        ? JSON.stringify([...node.options].map(option => [option.label, option.disabled, option.hidden]))
        : node.selectedOptions[0]?.label) :
        node.matches('input[type=checkbox],input[type=radio]') ? node.getAttribute('aria-label') :
        tag === 'input' || tag === 'textarea' ? node.value || node.placeholder || node.getAttribute('aria-label') :
          node.getAttribute('aria-label') || node.alt;
      const text = (label || '').replace(/\s+/g, ' ').trim();
      const decorated = css.backgroundColor !== 'rgba(0, 0, 0, 0)' || css.backgroundImage !== 'none' ||
        css.boxShadow !== 'none' || css.outlineStyle !== 'none' || css.opacity !== '1' ||
        ['Top', 'Right', 'Bottom', 'Left'].some(side => css['border' + side + 'Width'] !== '0px');
      const layout = /flex|grid/.test(css.display);
      const spacing = ['Top', 'Right', 'Bottom', 'Left'].some(side =>
        css['padding' + side] !== '0px' || css['margin' + side] !== '0px');
      const excluded = ignored.has(node);
      if (node === root || role || control || text || spacing || decorated || layout || ignored.has(node)) {
        const style = Object.fromEntries(properties.map(key => [key, css.getPropertyValue(key).trim()]));
        // 文字排除會遮住整個方框，額外核對全部計算樣式，原始字串不得離開量測流程。
        if (ignored.has(node)) {
          const chain = [];
          for (const pseudo of [null, '::first-letter', '::first-line']) {
            const computed = getComputedStyle(node, pseudo);
            chain.push([...computed].sort().map(k => [k, computed.getPropertyValue(k)]));
          }
          // 祖先僅保留偽元素施加的額外文字效果，避免比較無裝飾包裝的層數與頁面高度。
          for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
            const base = getComputedStyle(ancestor);
            if (base.textDecorationLine !== 'none') chain.push(['decoration', base.textDecorationLine,
              base.textDecorationColor, base.textDecorationStyle, base.textDecorationThickness]);
            for (const pseudo of ['::first-letter', '::first-line']) {
              const effect = getComputedStyle(ancestor, pseudo);
              for (const k of ['color', '-webkit-text-fill-color', 'opacity', 'visibility', 'font-size',
                'font-family', 'font-weight', 'letter-spacing', 'word-spacing', 'text-transform',
                'background-color', 'background-image', 'text-decoration', 'text-decoration-line',
                'text-decoration-color', 'text-decoration-style', 'text-decoration-thickness']) {
                const value = effect.getPropertyValue(k);
                if (k === 'background-color' && value === 'rgba(0, 0, 0, 0)') continue;
                if (k === 'background-image' && value === 'none') continue;
                if (value !== base.getPropertyValue(k)) chain.push([pseudo, k, value]);
              }
            }
          }
          style.excludedStyle = JSON.stringify(chain);
        }
        if (Object.entries(style).some(([name, value]) =>
          !['font-family', 'list-style-type', 'excludedStyle'].includes(name) && /[="'\\]|url\s*\(/i.test(value))) throw Error();
        const box = { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height };
        const masked = graphic || node.matches('input,textarea,select,progress,meter') || ignored.has(node) ||
          !!text && (!publicText.includes(text) || privateNodes.some(n => node.contains(n) || n.contains(node)));
        elements.push({ role: role || (text ? 'text' : 'group'), text: ignored.has(node) ? '' : text,
          control, graphic, masked, layoutOnly: node !== root && layout && !spacing && !decorated && !role && !control && !text,
          exclusionIndex: ignored.get(node), excluded: ignored.delete(node), locator,
          level: Number(node.getAttribute('aria-level')) || (heading ? Number(tag[1]) : 0),
          depth, order: elements.length, box, style });
        depth++;
      }
      if (excluded || graphic || node.matches('select,textarea,input')) return;
    }
    // 依 DOM 順序穿插量測文字與元素。區塊、控制項和排版子項各自分段。
    const boundary = tag === 'br' || !['inline', 'contents'].includes(css.display) || elements.at(-1)?.locator === locator;
    if (boundary) current = null;
    let index = 0;
    for (const child of node.childNodes) {
      if (child.nodeType === 1) visit(child, locator + ' > :nth-child(' + (++index) + ')', depth);
      if (visible && child.nodeType === 3) measureText(child, css, locator, depth);
    }
    if (boundary) current = null;
  }

  let current = null;
  /** 只比文字實際使用的樣式，外框、背景與排版由元素本身量測。 */
  function textStyle(parent, css) {
    const keys = [...properties.slice(0, 11), 'word-spacing', 'font-variant', '-webkit-text-fill-color',
      '-webkit-text-stroke-color', '-webkit-text-stroke-width'];
    const style = Object.fromEntries(properties.map(k => [k, keys.includes(k) ? css.getPropertyValue(k).trim() : 'normal']));
    for (let node = parent; node; node = node.parentElement) {
      const base = getComputedStyle(node);
      if (base.textDecorationLine === 'none') continue;
      style['text-decoration-line'] = base.textDecorationLine;
      style['text-decoration-style'] = base.textDecorationStyle;
      style['text-decoration-color'] = base.textDecorationColor;
      break;
    }
    return style;
  }

  /** 裸文字與中性包裝共用 Range，連續同樣式片段取聯集。跨節點遮罩涵蓋共同祖先。 */
  function measureText(child, css, locator, depth) {
    const range = document.createRange();
    const raw = child.textContent;
    const value = raw.replace(/\s+/g, ' ');
    if (!value.trim()) {
      // 自動折行處的可折疊空白可能沒有寬度，仍須與單一文字節點中的空格一致。
      if (current) current.space = true;
      return;
    }
    // 只取首尾可見字元之間的方框，片段間仍以實際排版間隔和像素摘要驗證空白。
    range.setStart(child, raw.length - raw.trimStart().length);
    range.setEnd(child, raw.trimEnd().length);
    const rect = range.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const parent = child.parentElement;
    const style = textStyle(parent, css);
    const signature = JSON.stringify(style);
    const hidden = privateNodes.some(n => parent.contains(n) || n.contains(parent));
    const x = rect.x - origin.x, y = rect.y - origin.y;
    if (current && current.item === elements.at(-1) && current.signature === signature) {
      const { item } = current;
      const left = Math.min(x, item.box.x), top = Math.min(y, item.box.y);
      item.box = { x: left, y: top, width: Math.max(x + rect.width, item.box.x + item.box.width) - left,
        height: Math.max(y + rect.height, item.box.y + item.box.height) - top };
      item.text += (current.space || value.startsWith(' ') ? ' ' : '') + value.trim();
      current.space = value.endsWith(' ');
      current.hidden ||= hidden;
      while (locator !== item.locator && !locator.startsWith(item.locator + ' > ')) {
        item.locator = item.locator.slice(0, item.locator.lastIndexOf(' > '));
      }
      item.masked = current.hidden || !publicText.includes(item.text);
      return;
    }
    const item = { role: 'text', text: value.trim(), control: '', graphic: false,
      masked: hidden || !publicText.includes(value.trim()), layoutOnly: false, excluded: false,
      locator, level: 0, depth, order: elements.length,
      box: { x, y, width: rect.width, height: rect.height }, style };
    elements.push(item);
    current = { item, signature, hidden, space: value.endsWith(' ') };
  }
  visit(root, ':scope', 0);
  if (ignored.size || !elements.some(e => e.text || e.excluded || e.control || e.graphic ||
    !['generic', 'group', 'main', 'navigation', 'list', 'table', 'row'].includes(e.role))) throw Error();
  // 截圖左上角向下取整，保留小數部分以換算元素在 PNG 的實際起點。
  const offset = { x: origin.x - Math.floor(origin.x), y: origin.y - Math.floor(origin.y) };
  return { elements, offset, viewport: { width: innerWidth, height: innerHeight } };
}

/** 擷取與證據複核共用的必要樣式，前十一項亦用於判別內層文字差異。 */
export const properties = ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'color', 'text-decoration-line', 'text-transform', 'text-shadow', 'white-space',
  'background-color', 'background-image', 'opacity', 'text-align', 'text-decoration-style', 'text-decoration-color',
  'overflow-x', 'overflow-y', 'text-overflow', 'outline-style', 'outline-color', 'outline-width', 'outline-offset',
  'list-style-type', 'list-style-position', 'filter', 'transform', 'clip-path', '-webkit-text-fill-color',
  '-webkit-text-stroke-width', '-webkit-text-stroke-color',
  'text-indent', 'vertical-align', 'word-spacing', 'font-variant', 'object-fit', 'object-position',
  'z-index', 'backdrop-filter', 'mix-blend-mode',
  'row-gap', 'column-gap', 'justify-content', 'align-items', 'flex-direction', 'box-shadow',
  ...['top-left', 'top-right', 'bottom-left', 'bottom-right'].map(c => 'border-' + c + '-radius'),
  ...['left', 'right', 'top', 'bottom'].flatMap(s => ['padding-' + s, 'margin-' + s,
    'border-' + s + '-width', 'border-' + s + '-style', 'border-' + s + '-color'])];

/** 全頁拒絕作者建立的 Shadow DOM，包含區域外的浮層，保留瀏覽器原生控制項。 */
async function rejectShadow(page) {
  const session = await page.context().newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (['open', 'closed'].includes(node.shadowRootType)) throw Error();
      if (node.contentDocument) stack.push(node.contentDocument);
      for (const child of node.children ?? []) stack.push(child);
      for (const shadow of node.shadowRoots ?? []) stack.push(shadow);
    }
  } finally {
    await session.detach();
  }
}

/** 檢查指定狀態、文件、圖片、字型、登入頁與載入訊號。 */
async function ready(page, frame, target) {
  if (page.context().pages().length !== 1 || !await frame.locator(target.ready).isVisible()) throw Error();
  await rejectShadow(page);
  for (const current of page.frames()) {
    if (/\/(login|sign-?in|auth)([/?#.]|$)/i.test(safeAddress(current.url()).pathname) ||
      await current.locator('input[type=password]:visible, [aria-busy=true]:visible, [role=progressbar]:visible').count() ||
      !await current.evaluate(async () => {
        await document.fonts.ready;
        return document.contentType === 'text/html' && document.readyState === 'complete' &&
          [...document.images].every(img => img.complete && img.naturalWidth);
      })) throw Error();
  }
}

/** 偵測區域和其外框上的外部內容，含不接收指標事件的浮層。無法排除遮擋時停止取證。 */
function rejectOverlap(root) {
  const area = root.getBoundingClientRect();
  if (root.localName === 'iframe') {
    for (let n = root; n; n = n.parentElement) {
      const css = getComputedStyle(n);
      if (css.transform !== 'none' || css.scale !== 'none' || css.rotate !== 'none' ||
          css.clipPath !== 'none' || css.perspective !== 'none' || css.zoom !== '1' ||
          css.offsetPath !== 'none' || css.filter !== 'none') throw Error();
    }
  }
  /** 右緣與下緣相接不算交疊。 */
  const intersects = r => r.width > 0 && r.height > 0 && r.right > area.left && r.left < area.right &&
    r.bottom > area.top && r.top < area.bottom;
  for (const other of document.querySelectorAll('*')) {
    const css = getComputedStyle(other);
    const inside = root.contains(other);
    // 祖先、框架外層及零尺寸節點的繪製也可能穿過遮罩。
    if (/url\(|image-set\(/i.test(css.backgroundImage) || css.borderImageSource !== 'none' ||
      css.maskImage !== 'none' || !['none', 'normal'].includes(css.content) ||
      css.listStyleImage !== 'none' || css.webkitBoxReflect !== 'none' ||
      (other.matches('svg,img,video,canvas,iframe,object,embed') &&
        ([css.overflowX, css.overflowY].includes('visible') || /[1-9]/.test(css.overflowClipMargin))) ||
      (css.display.includes('list-item') && !['disc', 'square', 'circle', 'decimal', 'none',
        'disclosure-open', 'disclosure-closed'].includes(css.listStyleType)) ||
      ((!inside || other === root) && (css.boxShadow !== 'none' || css.textShadow !== 'none' ||
        css.filter !== 'none' || css.outlineStyle !== 'none' || css.backdropFilter !== 'none'))) throw Error();
    if (other.shadowRoot || ['::before', '::after', '::marker'].some(p =>
      !['none', 'normal'].includes(getComputedStyle(other, p).content))) throw Error();
    for (const pseudo of ['::first-letter', '::first-line', '::placeholder', '::marker', '::backdrop']) {
      const effect = getComputedStyle(other, pseudo);
      if (effect.textShadow !== 'none' || effect.filter !== 'none' || effect.webkitTextStrokeWidth !== '0px' ||
        /url\(|image-set\(/i.test(effect.backgroundImage)) throw Error();
    }
    if (inside) continue;
    if (css.display === 'none' || css.visibility !== 'visible' || css.opacity === '0') continue;
    if (!other.contains(root) && intersects(other.getBoundingClientRect())) throw Error();
    for (const child of other.childNodes) {
      if (child.nodeType !== 3 || !child.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(child);
      if ([...range.getClientRects()].some(intersects)) throw Error();
    }
  }
}

/** 只允許同一規格的兩側比對私密資料，報告不提供可跨輪比對的摘要。 */
function privateDigest(value, key) {
  return createHmac('sha256', key).update(value).digest('hex');
}

/** 僅在暫存記憶體中比對圖像像素的 PNG 摘要，不保存原始圖像或來源。 */
async function measure(region, options, key) {
  await region.evaluate(rejectOverlap);
  const result = await region.evaluate(snapshot, options);
  for (const item of result.elements) {
    if (item.excluded) item.style.excludedStyle = privateDigest(item.style.excludedStyle, key);
    for (const name of ['font-family', 'list-style-type']) {
      item.style[name] = privateDigest(item.style[name], key);
    }
    if (/^(value=)|(^|\|)selected=/.test(item.control)) item.control = 'hmac:' + privateDigest(item.control, key);
    if (item.graphic) {
      const node = item.locator === ':scope' ? region : region.locator('css=' + item.locator);
      item.control += '|png:' + privateDigest(await node.screenshot({ scale: 'css' }), key);
    }
  }
  protectText(result.elements, options.publicText, key);
  assertSafeFields(result);
  return result;
}

/** Playwright 只遮元素外框。逐段確認遮罩可包住後代文字，拒絕外溢與不可界定的繪製效果。 */
function checkMaskBounds(node) {
  const rect = node.getBoundingClientRect();
  for (const child of node.querySelectorAll('*')) {
    const css = getComputedStyle(child);
    const box = child.getBoundingClientRect();
    if (css.filter !== 'none' || css.textShadow !== 'none' || css.webkitTextStrokeWidth !== '0px' ||
      (box.width && box.height && (box.left < rect.left || box.top < rect.top ||
        box.right > rect.right || box.bottom > rect.bottom))) throw Error();
  }
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.textContent.trim()) continue;
    const range = document.createRange();
    range.selectNodeContents(text);
    for (const r of range.getClientRects()) {
      if (r.width && r.height && (r.left < rect.left || r.top < rect.top ||
        r.right > rect.right || r.bottom > rect.bottom)) throw Error();
    }
  }
  for (let current = node; current; current = current.parentElement) {
    const css = getComputedStyle(current);
    if (css.filter !== 'none' || css.textShadow !== 'none' || css.webkitTextStrokeWidth !== '0px') throw Error();
  }
}

/** 逐一檢查指定遮罩與自動遮罩，任一未命中不得發布。 */
async function masksFor(region, selectors, elements) {
  if (!Array.isArray(selectors) || !selectors.length) throw Error();
  const masks = [];
  for (const selector of selectors) {
    if (typeof selector !== 'string' || !selector.trim()) throw Error();
    const locator = region.locator('css=' + selector);
    if (await locator.count() !== 1 || !await locator.isVisible()) throw Error();
    masks.push(locator);
  }
  for (const item of elements) {
    if (!item.masked) continue;
    const locator = item.locator === ':scope' ? region : region.locator('css=' + item.locator);
    if (!await locator.isVisible()) throw Error();
    masks.push(locator);
  }
  for (const locator of masks) await locator.evaluate(checkMaskBounds);
  return masks;
}

/** 兩側各使用全新隔離環境。遮罩截圖前後重查狀態與原始量測，拒絕漂移且不得重拍。 */
export async function captureRegion(browser, url, target, viewport, exclusions, publicText, key, withImage) {
  const address = safeAddress(url);
  const hash = sourceHash(address);
  if (!target.region || !target.ready) throw Error();
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false });
  try {
    let failed = false;
    const fail = () => { failed = true; };
    context.on('requestfailed', fail);
    context.on('response', response => { if (response.status() >= 400) fail(); });
    await restrictNetwork(context, address, fail);
    const page = await context.newPage();
    page.on('pageerror', fail);
    page.setDefaultTimeout(5000);
    await page.goto(address.href, { waitUntil: 'load', timeout: 15000 });
    const frame = target.frame ? page.frameLocator(target.frame) : page;
    await frame.locator(target.ready).waitFor({ state: 'visible' });
    const region = frame.locator(target.region);
    await region.waitFor({ state: 'visible' });
    if (target.frame) await page.locator(target.frame).evaluate(rejectOverlap);
    const options = { exclusions, properties, publicText, masks: target.masks ?? [] };
    await ready(page, frame, target);
    const result = await measure(region, options, key);
    if (failed || result.viewport.width !== viewport.width || result.viewport.height !== viewport.height) throw Error();
    // 量測未涵蓋的渲染差異也不可通過。只在記憶體摘要，核准的動態文字另以定位遮罩。
    const pixels = await region.screenshot({ scale: 'css',
      mask: exclusions.map(selector => region.locator('css=' + selector)) });
    const visualHash = privateDigest(pixels, key);
    let image;
    if (withImage) {
      const mask = await masksFor(region, options.masks, result.elements);
      image = await region.screenshot({ mask, maskColor: '#000000', scale: 'css' });
      await masksFor(region, options.masks, result.elements);
      if (!isDeepStrictEqual(result, await measure(region, options, key))) throw Error();
    }
    await ready(page, frame, target);
    if (target.frame) await page.locator(target.frame).evaluate(rejectOverlap);
    if (failed || sourceHash(address) !== hash) throw Error();
    return { image, pixels, data: { region: target.region, frame: target.frame, sourceHash: hash, visualHash,
      entryHash: digest(address.href), ...result } };
  } finally {
    await context.close();
  }
}
