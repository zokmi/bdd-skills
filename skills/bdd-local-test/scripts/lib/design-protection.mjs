import { createHash, createHmac } from 'node:crypto';
import { closeSync, openSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 對來源與影像建立可複核摘要，報告不接收網址原文。 */
export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 所有可能進入報告的字串都檢查，保留單純 CSS ID 選擇器。 */
export function assertSafeFields(value) {
  if (typeof value === 'string') {
    if (/[?]|%(?:3f|23|26|3d)|[&#][^\s]*=|:\/\/|url\s*\(|[./][^\s#]+#[^\s]+/i.test(value)) throw Error();
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      assertSafeFields(key);
      assertSafeFields(item);
    }
  }
}

/** 同一規格共用一次性金鑰。未明列為公開的文字仍可配對，原文不入報告。 */
export function protectText(elements, publicText, key) {
  for (const element of elements) {
    if (element.text && (element.masked || !publicText.includes(element.text))) {
      element.text = 'hmac:' + createHmac('sha256', key).update(element.text).digest('hex');
    }
  }
}

/** 拒絕帳密、查詢、片段、遠端檔案與 UNC 路徑。 */
export function safeAddress(url) {
  const address = new URL(url);
  if (!['file:', 'http:', 'https:'].includes(address.protocol) || address.username || address.password ||
      address.search || address.hash || (address.protocol === 'file:' &&
      (address.host || /^[/\\]{2}/.test(decodeURIComponent(address.pathname))))) throw Error();
  return address;
}

/** 本機只准入口目錄中的實體檔案，網頁只准同源唯讀請求，禁止轉址與 WebSocket。 */
export async function restrictNetwork(context, address, fail) {
  const local = address.protocol === 'file:';
  const folder = local && dirname(realpathSync(fileURLToPath(address)));
  await context.routeWebSocket('**/*', socket => {
    fail();
    return socket.close();
  });
  await context.route('**/*', async route => {
    try {
      const request = route.request();
      const url = safeAddress(request.url());
      if (!['GET', 'HEAD'].includes(request.method()) || url.protocol !== address.protocol ||
          url.origin !== address.origin || request.redirectedFrom()) throw Error();
      if (local) {
        const path = relative(folder, realpathSync(fileURLToPath(url)));
        if (isAbsolute(path) || path.startsWith('..')) throw Error();
        return await route.continue();
      }
      const response = await route.fetch({ maxRedirects: 0, timeout: 15000 });
      try {
        if (!response.ok()) throw Error();
        await route.fulfill({ response });
      } finally {
        await response.dispose();
      }
    } catch {
      fail();
      await route.abort().catch(() => {});
    }
  });
}

/** 兩側皆通過擷取核對才將記憶體中的遮罩圖排他寫入；失敗只清除本次建立的檔案。 */
export function publishImages(directory, index, row, images) {
  const created = [];
  try {
    for (const side of ['prototype', 'implementation']) {
      const name = index + '-' + side + '.png';
      const path = join(directory, name);
      const bytes = images[side];
      const fd = openSync(path, 'wx', 0o600);
      created.push(path);
      try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
      row[side].screenshot = name;
      row[side].screenshotHash = digest(bytes);
    }
  } catch (error) {
    const failures = [];
    for (const path of created) {
      try { unlinkSync(path); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], '截圖清理失敗');
    throw error;
  }
}
