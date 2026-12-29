import { createHash, createHmac, randomBytes } from 'node:crypto';
import { captureRegion } from './design-region.mjs';
import { assertSafeFields, publishImages } from './design-protection.mjs';
import { compareRegions, translation } from './design-matching.mjs';

export { compareRegions };

/** 綁定完整規格，欄位排序不影響證據。 */
export function specFingerprint(spec) {
  const json = JSON.stringify(spec, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return createHash('sha256').update(json).digest('hex');
}

/** 兩側各用獨立上下文。例外不得輸出導覽網址或頁面內容。 */
export async function compareDesign(browser, specs, urls, directory, implementationVersion) {
  const results = [];
  for (const [index, spec] of specs.entries()) {
    const { id, source, version, screen, state, viewport, exclusions = [], publicText = [] } = spec;
    const row = { id: /^UI-\d+$/.test(id) ? id : null, status: 'INCOMPLETE', differences: [] };
    results.push(row);
    try {
      assertSafeFields({ spec, directory, implementationVersion });
      if (!row.id || ![source, version, screen, state].every(nonempty) ||
          JSON.stringify([source, version, screen, state, implementationVersion, publicText, directory,
            exclusions.map(e => [e.reason, e.approval])]).includes('#') ||
          ![viewport.width, viewport.height].every(n => Number.isSafeInteger(n) && n > 0) ||
          !Array.isArray(publicText) || !publicText.every(nonempty) ||
          exclusions.some(e => ![e.reason, e.approval, e.prototype, e.implementation].every(nonempty))) throw Error();
      Object.assign(row, { source, version, screen, state, viewport, exclusions, implementationVersion,
        fingerprint: specFingerprint(spec) });
      const images = {}, pixels = [], key = randomBytes(32);
      // 單側嵌入時兩者的預設畫布不同。擷取前決定是否處理預設淺色底，不依比對結果重拍。
      const crossFrame = Boolean(spec.prototype.frame) !== Boolean(spec.implementation.frame);
      for (const side of ['prototype', 'implementation']) {
        row.error = side + ' 載入、狀態、區域、遮罩或可見內容量測不完整';
        const url = urls[id]?.[side] ?? urls[side];
        const { data, image, pixels: rendered } = await captureRegion(browser, url, spec[side], viewport,
          exclusions.map(e => e[side]), publicText, key, !!directory, crossFrame);
        pixels.push(rendered);
        data.entrySource = urls[id]?.[side] ? 'id' : 'default';
        row[side] = data;
        images[side] = image;
      }
      row.error = '比對規格或截圖發布失敗';
      let result = compareRegions(spec, row.prototype, row.implementation);
      if (result.differences[0]?.property === 'visualHash' && spec.tolerance) {
        await measureTranslation(browser, row, pixels, key);
        result = compareRegions(spec, row.prototype, row.implementation);
      }
      assertSafeFields({ row, result });
      if (directory && result.status !== 'INCOMPLETE') {
        publishImages(directory, index, row, images);
        for (const difference of result.differences) {
          difference.prototype.screenshot = row.prototype.screenshot;
          difference.implementation.screenshot = row.implementation.screenshot;
        }
      }
      Object.assign(row, result);
      delete row.error;
    } catch (error) {
      if (error instanceof AggregateError) row.error = '截圖清理失敗，請隔離本輪目錄';
      delete row.prototype;
      delete row.implementation;
      row.error ??= '規格不完整或含不安全的欄位';
    }
  }
  const invalid = !results.length || new Set(results.map(r => r.id)).size !== results.length;
  return { status: invalid || results.some(r => r.status === 'INCOMPLETE') ? 'INCOMPLETE'
    : results.some(r => r.status === 'FAIL') ? 'FAIL' : 'PASS', results };
}

/** 隔離空白頁解碼位圖。移動區與空出的背景做反向循環位移，每個像素剛好比對一次。 */
async function measureTranslation(browser, row, pixels, key) {
  const shift = translation(row.prototype, row.implementation);
  if (!shift) return;
  const page = await browser.newPage();
  try {
    const values = await page.evaluate(async ({ images, shift }) => {
      const { x, y, w, h, dx, dy } = shift;
      return Promise.all(images.map(async (encoded, index) => {
        const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const { width, height } = bitmap;
        if (x < 0 || y < 0 || x + w > width || y + h > height) throw Error();
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        if (index) {
          const src = ctx.getImageData(x, y, w, h);
          const dst = ctx.createImageData(w, h);
          const input = new Uint32Array(src.data.buffer), output = new Uint32Array(dst.data.buffer);
          for (let v = 0; v < h; v++) {
            for (let u = 0; u < w; u++) {
              output[v * w + u] = input[((v + dy + h) % h) * w + (u + dx + w) % w];
            }
          }
          ctx.putImageData(dst, x, y);
        }
        return canvas.toDataURL();
      }));
    }, { images: pixels.map(bytes => bytes.toString('base64')), shift });
    for (const [i, side] of [row.prototype, row.implementation].entries()) {
      if (!values[i].startsWith('data:image/png;base64,')) throw Error();
      side.alignment = { ...shift, hash: createHmac('sha256', key).update(values[i]).digest('hex') };
    }
  } finally {
    await page.close();
  }
}

/** 規格文字不可只有空白。 */
function nonempty(value) {
  return typeof value === 'string' && !!value.trim();
}
