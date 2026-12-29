import { isDeepStrictEqual } from 'node:util';
import { createHmac } from 'node:crypto';
import { sourceHash } from './design-evidence.mjs';
import { assertSafeFields, digest, protectText, restrictNetwork, safeAddress } from './design-protection.mjs';

/** 在瀏覽器內僅讀取可見節點，略過無內容、無外觀的結構包裝。 */
function snapshot(root, { exclusions, properties, publicText, masks, bodyViewport }) {
  const origin = root.getBoundingClientRect();
  if (window !== window.top && (origin.left < 0 || origin.top < 0 ||
      origin.right > document.documentElement.clientWidth || origin.bottom > document.documentElement.clientHeight ||
      origin.right > innerWidth || origin.bottom > innerHeight)) throw Error();
  /** 區域截圖不涵蓋方框外的內容，含公開文字，不能以區域內的比對結果放行。 */
  function requireInside(box) {
    if (box.width && box.height && (box.left < origin.left || box.top < origin.top ||
      box.right > origin.right || box.bottom > origin.bottom)) throw Error('區域越界');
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
    if (node.readOnly && (node.matches('textarea') || (node.matches('input') &&
        ['text', 'search', 'tel', 'url', 'email', 'password', 'date', 'month', 'week', 'time', 'datetime-local', 'number'].includes(node.type)))) {
      state.push('readonly');
    }
    if (node.matches('details[open]')) state.push('open');
    if (node.matches('select')) state.push('selected=' + [...node.selectedOptions].map(option => option.index).join(','));
    for (const name of ['aria-expanded', 'aria-checked', 'aria-selected', 'aria-pressed', 'aria-disabled']) {
      const value = node.getAttribute(name);
      if (value === null) continue;
      if (!['true', 'false', 'mixed'].includes(value)) throw Error();
      state.push(name + '=' + value);
    }
    // 缺省及 false 代表未啟用。只接受已知列舉，避免把任意屬性內容帶出頁面。
    for (const [name, allowed] of [['aria-readonly', ['true']],
      ['aria-current', ['true', 'page', 'step', 'location', 'date', 'time']],
      ['aria-invalid', ['true', 'grammar', 'spelling']]]) {
      const value = node.getAttribute(name)?.trim().toLowerCase();
      if (!value || value === 'false') continue;
      if (!allowed.includes(value)) throw Error();
      state.push(name + '=' + value);
    }
    return state.join('|');
  }

  /** 無框節點本身無法用 checkVisibility 判斷，改由最近的有框祖先核對整條透明度鏈。 */
  function visibleContainer(node) {
    let parent = node.parentElement;
    while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
    return parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  }

  /** 字行須與所有實際裁切祖先有交集。外框有邊框不代表內容區有高度。 */
  function requireUnclippedText(node, box) {
    if (!box.width || !box.height) return;
    let { left, top, right, bottom } = box;
    for (let parent = node; parent; parent = parent.parentElement) {
      const css = getComputedStyle(parent);
      const paint = /\b(paint|strict|content)\b/.test(css.contain) || css.contentVisibility === 'auto';
      if (css.display === 'contents' || css.display === 'inline' ||
          (!paint && css.overflowX === 'visible' && css.overflowY === 'visible')) continue;
      // regionBounds 已用視窗邊界確認鎖定軸。傳播到視窗的 body 不再用自身盒子裁切。
      if (parent === document.documentElement || (parent === document.body && bodyViewport)) continue;
      const rect = parent.getBoundingClientRect();
      if (paint || css.overflowX !== 'visible') {
        const x = rect.left + parent.clientLeft;
        left = Math.max(left, x);
        right = Math.min(right, x + parent.clientWidth);
      }
      if (paint || css.overflowY !== 'visible') {
        const y = rect.top + parent.clientTop;
        top = Math.max(top, y);
        bottom = Math.min(bottom, y + parent.clientHeight);
      }
      if (left >= right || top >= bottom) throw Error('字行遭裁切');
    }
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
    // 無自身方框的中性包裝仍可量測字行。不能略過角色；私密文字仍須另通過完整遮罩檢查。
    const contents = css.display === 'contents' && css.visibility === 'visible' &&
      node.matches('span,div') && !node.matches('[role],[aria-label],[tabindex]') && !controlState(node);
    if (css.visibility === 'visible') {
      for (const child of node.childNodes) {
        if (child.nodeType !== 3 || !child.textContent.trim()) continue;
        if (contents && !visibleContainer(node)) throw Error();
        const range = document.createRange();
        range.selectNodeContents(child);
        for (const box of range.getClientRects()) {
          if (!visible && !contents && box.width && box.height) throw Error('字行容器遭裁切或隱藏');
          requireInside(box);
          requireUnclippedText(node, box);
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
        css.backdropFilter !== 'none' || css.mixBlendMode !== 'normal' ||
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
    const inlineText = css.display === 'inline-block' && !node.childElementCount && css.position === 'static' &&
      css.verticalAlign === 'baseline' && css.transform === 'none';
    // flex 會把行內子項轉成區塊。只把無裝飾的純文字子項視為可銜接的字行。
    const flexText = node !== root && css.display === 'block' && !node.childElementCount &&
      css.position === 'static' && css.transform === 'none' && getComputedStyle(node.parentElement).display.endsWith('flex');
    const boundary = tag === 'br' || (!inlineText && !flexText && !['inline', 'contents'].includes(css.display)) ||
      elements.at(-1)?.locator === locator;
    if (boundary) current = null;
    let index = 0;
    for (const child of node.childNodes) {
      if (child.nodeType === 1) visit(child, locator + ' > :nth-child(' + (++index) + ')', depth);
      if (child.nodeType === 3 && (visible || contents ||
          (css.display === 'inline' && css.visibility === 'visible' && !child.textContent.trim()))) {
        measureText(child, css, locator, depth, flexText || css.display.endsWith('flex'));
      }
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

  /** 單節點內與跨標籤的空白採相同排版規則。折行或零字級造成的零寬間隔不影響可見文字。 */
  function renderedText(child, range) {
    return child.textContent.replace(/\s+/g, (space, index) => {
      range.setStart(child, index);
      range.setEnd(child, index + space.length);
      return [...range.getClientRects()].some(box => box.width > 0 && box.height > 0) ? ' ' : '';
    });
  }

  /** 裸文字與中性包裝共用 Range，連續同樣式片段取聯集。跨節點遮罩涵蓋共同祖先。 */
  function measureText(child, css, locator, depth, flexText) {
    const range = document.createRange();
    const raw = child.textContent;
    // 文案及遮罩依來源正規化，另存算繪空白，禁止折行後借用不同文案的公開資格。
    const value = raw.replace(/\s+/g, ' ');
    const painted = renderedText(child, range);
    if (!value.trim()) {
      if (current && value) {
        current.space = true;
        current.visibleSpace ||= !!painted;
      }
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
    // 無框文字即使併入鄰近字行也不可借用祖先方框宣稱遮罩成功。
    if (css.display === 'contents' && (hidden || !publicText.includes(value.trim()))) throw Error();
    const x = rect.x - origin.x, y = rect.y - origin.y;
    const previous = current?.item.box;
    const adjacent = previous && previous.y === y && previous.height === rect.height && previous.x + previous.width === x;
    if (current && current.item === elements.at(-1) && current.signature === signature &&
        (!(flexText || current.flexText) || adjacent)) {
      const { item } = current;
      const left = Math.min(x, item.box.x), top = Math.min(y, item.box.y);
      item.box = { x: left, y: top, width: Math.max(x + rect.width, item.box.x + item.box.width) - left,
        height: Math.max(y + rect.height, item.box.y + item.box.height) - top };
      item.text += (current.space || value.startsWith(' ') ? ' ' : '') + value.trim();
      item.painted += (current.visibleSpace || painted.startsWith(' ') ? ' ' : '') + painted.trim();
      current.visibleSpace = painted.endsWith(' ');
      item.fragments.push(value.trim());
      current.space = value.endsWith(' ');
      current.hidden ||= hidden;
      while (locator !== item.locator && !locator.startsWith(item.locator + ' > ')) {
        item.locator = item.locator.slice(0, item.locator.lastIndexOf(' > '));
      }
      item.masked = current.hidden || !publicText.includes(item.text);
      return;
    }
    const item = { role: 'text', text: value.trim(), painted: painted.trim(), fragments: [value.trim()], control: '', graphic: false,
      masked: hidden || !publicText.includes(value.trim()), layoutOnly: false, excluded: false,
      locator, level: 0, depth, order: elements.length,
      box: { x, y, width: rect.width, height: rect.height }, style };
    elements.push(item);
    current = { item, signature, hidden, flexText, space: value.endsWith(' '), visibleSpace: painted.endsWith(' ') };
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
function rejectOverlap(root, crossFrame) {
  const area = root.getBoundingClientRect();
  if (root.localName === 'iframe') {
    for (let n = root; n; n = n.parentElement) {
      const css = getComputedStyle(n);
      if (css.clip !== 'auto' || css.clipPath !== 'none') throw Error('框架裁切範圍無法確認');
      if (css.transform !== 'none' || css.scale !== 'none' || css.rotate !== 'none' ||
          css.perspective !== 'none' || css.zoom !== '1' ||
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
    // 偽元素沒有自己的量測框，無法獨立核對混色底圖。遇到背景效果時拒絕產生通過證據。
    const pseudos = ['::first-letter', '::first-line', '::placeholder', '::marker', '::backdrop'];
    if (crossFrame && other.localName === 'details') pseudos.push('::details-content');
    if (crossFrame && other.matches('input[type=file]')) pseudos.push('::file-selector-button');
    for (const pseudo of pseudos) {
      const effect = getComputedStyle(other, pseudo);
      if (crossFrame && ((effect.backdropFilter && effect.backdropFilter !== 'none') ||
          (effect.mixBlendMode && effect.mixBlendMode !== 'normal'))) throw Error('偽元素背景效果無法確認');
      if (!effect.length && (pseudo === '::details-content' || pseudo === '::file-selector-button')) continue;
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
async function measure(region, options, key, capture) {
  await region.evaluate(rejectOverlap, options.crossFrame);
  const result = await region.evaluate(snapshot, options);
  for (const item of result.elements) {
    // 原始片段不入證據；僅用於已確認改字後的差異歸類。
    if (item.fragments) {
      item.fragments = item.fragments.map(value => privateDigest('fragment:' + value, key));
      item.painted = privateDigest('painted:' + item.painted, key);
    }
    if (item.excluded) item.style.excludedStyle = privateDigest(item.style.excludedStyle, key);
    for (const name of ['font-family', 'list-style-type']) {
      item.style[name] = privateDigest(item.style[name], key);
    }
    if (/^(value=)|(^|\|)selected=/.test(item.control)) item.control = 'hmac:' + privateDigest(item.control, key);
    if (item.graphic) {
      const node = item.locator === ':scope' ? region : region.locator('css=' + item.locator);
      item.control += '|png:' + privateDigest(await node.screenshot(capture), key);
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

/** 由內而外定位，框架外只核對投影後的區域。截圖後只複查，不再移動。 */
function regionBounds(root, { position, child, crossFrame }) {
  const html = document.documentElement, body = document.body;
  const style = getComputedStyle(html);
  const quirks = document.compatMode === 'BackCompat';
  const view = quirks && body ? body : html;
  /** 僅查詢捲動狀態不等同於尺寸包含，仍須核對 body 傳播到視窗的鎖定軸。 */
  const uncontained = css => css.contain === 'none' && css.contentVisibility === 'visible' &&
    !css.containerType.split(' ').some(type => type === 'size' || type === 'inline-size');
  const bodyViewport = !!body && style.overflowX === 'visible' && style.overflowY === 'visible' &&
    uncontained(style) && uncontained(getComputedStyle(body));
  const viewportStyle = bodyViewport ? getComputedStyle(body) : style;
  const overflow = [viewportStyle.overflowX, viewportStyle.overflowY];
  const embedded = window !== window.top;
  if (child && (!root.matches('iframe') ||
      !root.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) throw Error('框架不可見');

  /** 框內座標以內容區為原點，不包含 iframe 的外框與內距。 */
  function targetBox() {
    const rect = root.getBoundingClientRect();
    if (!child) return rect;
    const css = getComputedStyle(root);
    const x = rect.left + root.clientLeft + parseFloat(css.paddingLeft);
    const y = rect.top + root.clientTop + parseFloat(css.paddingTop);
    return { left: x + child.left, top: y + child.top, right: x + child.right, bottom: y + child.bottom };
  }

  /** 預留邊框與捲軸，保留小數。怪異模式的 body.clientHeight 表示視窗而非內容盒。 */
  function bounds(node, css) {
    if (node === html) return { left: 0, top: 0, right: view.clientWidth, bottom: view.clientHeight };
    const rect = node.getBoundingClientRect();
    const bodyBox = quirks && node === body;
    return {
      left: rect.left + node.clientLeft, top: rect.top + node.clientTop,
      right: rect.right - (bodyBox ? parseFloat(css.borderRightWidth) : node.offsetWidth - node.clientWidth - node.clientLeft),
      bottom: rect.bottom - (bodyBox ? parseFloat(css.borderBottomWidth) : node.offsetHeight - node.clientHeight - node.clientTop),
    };
  }

  const layers = [];
  const locks = [];
  let fixed = getComputedStyle(root).position === 'fixed';
  for (let node = root.parentElement ?? html; node; node = node.parentElement) {
    const viewport = node === html;
    if (bodyViewport && node === body) continue;
    const css = getComputedStyle(viewport && bodyViewport ? body : node);
    fixed ||= css.position === 'fixed';
    if (!viewport && ['inline', 'contents'].includes(css.display)) continue;
    const paint = /\b(paint|strict|content)\b/.test(css.contain) || css.contentVisibility === 'auto';
    if (!viewport && !paint && css.overflowX === 'visible' && css.overflowY === 'visible') continue;
    const frame = bounds(node, css);
    /** 每軸分開處理。只有使用者能捲動的軸可以重新定位。 */
    function axis(overflow, offset) {
      const scroll = ['auto', 'scroll'].includes(overflow) || (viewport && overflow === 'visible');
      const clip = viewport || paint || overflow !== 'visible';
      if (clip && !scroll) locks.push([overflow, offset]);
      return { scroll, clip };
    }
    layers.push({ node, viewport, frame,
      x: axis(css.overflowX, viewport ? window.scrollX : node.scrollLeft),
      y: axis(css.overflowY, viewport ? window.scrollY : node.scrollTop) });
  }

  /** 可捲動容器若部分伸出鎖定的外框，只在剩餘可見區域內定位。 */
  function delta(index, axis, start, end, area) {
    if (!position || !layers[index][axis].scroll) return 0;
    let low = layers[index].frame[start], high = layers[index].frame[end];
    for (let i = index + 1; i < layers.length; i++) {
      const outer = layers[i];
      if (outer[axis].scroll) break;
      if (!outer[axis].clip) continue;
      low = Math.max(low, outer.frame[start]);
      high = Math.min(high, outer.frame[end]);
    }
    if (area[start] >= low && area[end] <= high) return 0;
    return (area[start] + area[end] - low - high) / 2;
  }

  /** 只有一般頁面可拍超出視窗的長區域，且仍須位於可捲動的文件範圍內。 */
  function check(layer, axis, start, end, offset, extent) {
    if (!layer[axis].clip) return;
    const low = axis === 'x' ? layer.frame.left : layer.frame.top;
    const high = axis === 'x' ? layer.frame.right : layer.frame.bottom;
    if (![start, end, low, high].every(Number.isFinite) || start >= end) throw Error('區域越界');
    if (start >= low && end <= high) return;
    if (!embedded && !fixed && layer.viewport && layer[axis].scroll && start + offset >= 0) {
      const oversized = end - start > high - low;
      if (oversized && end + offset <= extent) return;
      // scrollWidth / scrollHeight 僅回傳整數。只在可捲文件末端用同一單位核對可達性，
      // 不改變量測方框，不套用於裁切容器，也不替樣式或位置比較增設容差。
      const atEnd = start >= low && offset + high === extent;
      if (extent > high - low && (oversized || atEnd) && Math.round(end + offset) === extent) return;
    }
    throw Error('區域遭裁切');
  }

  for (const [i, layer] of layers.entries()) {
    const area = targetBox();
    const left = delta(i, 'x', 'left', 'right', area);
    const top = delta(i, 'y', 'top', 'bottom', area);
    if (left || top) (layer.viewport ? window : layer.node).scrollBy({ left, top, behavior: 'instant' });
    const box = targetBox();
    check(layer, 'x', box.left, box.right, window.scrollX, view.scrollWidth);
    check(layer, 'y', box.top, box.bottom, window.scrollY, view.scrollHeight);
  }
  const { left, top, right, bottom } = targetBox();
  // 深色、強制色及自訂色彩配置的預設底色具有視覺意義。截圖前後都核對此條件。
  const defaultLight = ['normal', 'light', 'only light'].includes(style.colorScheme) &&
    !document.querySelector('meta[name="color-scheme" i]') &&
    !matchMedia('(prefers-color-scheme: dark), (forced-colors: active)').matches;
  // 混色與背景濾鏡依賴實際底色。內外文件都要檢查，含區域外的祖先與重疊圖層。
  let backdrop = false;
  if (crossFrame) {
    // 原生控制項的內部偽元素無法靠列舉節點完整取得。僅在能排除樣式表效果時移除底色。
    // CSSOM 會序列化巢狀規則。外部匯入或讀取受限時保留原生底色，不另行載入或輸出樣式。
    try {
      backdrop = [...document.styleSheets, ...document.adoptedStyleSheets].some(sheet =>
        Array.from(sheet.cssRules).some(rule => rule.type === CSSRule.IMPORT_RULE ||
          /(?:backdrop-filter|mix-blend-mode)\s*:/i.test(rule.cssText)));
    } catch { backdrop = true; }
    for (const element of document.querySelectorAll('*')) {
      if (backdrop) break;
      const css = getComputedStyle(element);
      if (css.backdropFilter !== 'none' || css.mixBlendMode !== 'normal') {
        backdrop = true;
        break;
      }
    }
  }
  return { bodyViewport, overflow, locks, defaultLight, backdrop, area: embedded ? { left, top, right, bottom } : null };
}

/** 框內須在原視窗，框外可捲動至目標。兩層均檢查，且不把頁面文字帶回。 */
async function checkRegion(region, host, position, crossFrame) {
  const inner = await region.evaluate(regionBounds, { position: position && !host, crossFrame });
  if (!host) return { inner };
  if (!inner.area) throw Error('框架區域無法定位');
  const outer = await host.evaluate(regionBounds, { position, child: inner.area, crossFrame });
  await host.evaluate(rejectOverlap, crossFrame);
  return { inner, outer };
}

/** 兩側各使用全新隔離環境。遮罩截圖前後重查狀態與原始量測，拒絕漂移且不得重拍。 */
export async function captureRegion(browser, url, target, viewport, exclusions, publicText, key, withImage, crossFrame = false) {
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
    const host = target.frame ? page.locator(target.frame) : null;
    const options = { exclusions, properties, publicText, masks: target.masks ?? [], crossFrame };
    await ready(page, frame, target);
    const initial = await checkRegion(region, host, true, crossFrame);
    options.bodyViewport = initial.inner.bodyViewport;
    // 只移除瀏覽器預設底色，保留頁面自身的背景與透明度，完整 PNG（含 alpha）參與摘要。
    const capture = { scale: 'css', omitBackground: crossFrame &&
      Object.values(initial).every(layer => layer.defaultLight && !layer.backdrop) };
    const result = await measure(region, options, key, capture);
    if (failed || result.viewport.width !== viewport.width || result.viewport.height !== viewport.height) throw Error();
    // 量測未涵蓋的渲染差異也不可通過。只在記憶體摘要，核准的動態文字另以定位遮罩。
    const pixels = await region.screenshot({ ...capture,
      mask: exclusions.map(selector => region.locator('css=' + selector)) });
    const visualHash = privateDigest(pixels, key);
    let image;
    if (withImage) {
      const mask = await masksFor(region, options.masks, result.elements);
      image = await region.screenshot({ ...capture, mask, maskColor: '#000000' });
      await masksFor(region, options.masks, result.elements);
      if (!isDeepStrictEqual(result, await measure(region, options, key, capture))) throw Error();
    }
    await ready(page, frame, target);
    if (!isDeepStrictEqual(initial, await checkRegion(region, host, false, crossFrame))) throw Error('視窗裁切條件改變');
    if (failed || sourceHash(address) !== hash) throw Error();
    return { image, pixels, data: { region: target.region, frame: target.frame, sourceHash: hash, visualHash,
      entryHash: digest(address.href), ...result } };
  } finally {
    await context.close();
  }
}
