import { readFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, safeAddress } from './design-protection.mjs';

/** 只從本輪受信任的執行環境取得入口，證據中的路徑不作讀檔依據。 */
export function designUrls(specs) {
  const urls = { prototype: process.env.BDD_PROTOTYPE, implementation: process.env.BDD_IMPLEMENTATION };
  for (const { id } of specs) {
    if (!/^UI-\d+$/.test(id) || Object.hasOwn(urls, id)) throw Error();
    const suffix = id.replace('-', '_');
    urls[id] = { prototype: process.env['BDD_PROTOTYPE_' + suffix],
      implementation: process.env['BDD_IMPLEMENTATION_' + suffix] };
    const [left, right] = ['prototype', 'implementation'].map(side => safeAddress(urls[id][side] ?? urls[side]));
    if (left.href === right.href) throw Error();
  }
  return urls;
}

/** 本機主檔另核對內容摘要，遠端來源依文件指定的設計及建置版本。 */
export function sourceHash(address) {
  if (address.protocol !== 'file:') return null;
  const file = fileURLToPath(address);
  if (!lstatSync(file).isFile()) throw Error();
  return digest(readFileSync(file));
}

/** 依本輪指定的根目錄、固定檔名與入口核對 evidence，禁止由報告自選任意路徑。 */
export function verifyCapture(row, index, urls, folder) {
  const version = process.env.BDD_IMPLEMENTATION_VERSION;
  if (!version?.trim() || row.implementationVersion !== version) return 'stale-evidence';
  for (const side of ['prototype', 'implementation']) {
    const captured = row[side];
    if (!captured) return 'missing-evidence';
    const address = safeAddress(urls[row.id][side] ?? urls[side]);
    if (captured.entryHash !== digest(address.href) || captured.sourceHash !== sourceHash(address) ||
        captured.entrySource !== (urls[row.id][side] ? 'id' : 'default')) return 'stale-evidence';
    const name = index + '-' + side + '.png';
    const file = join(resolve(folder), name);
    // 舊版只接受與本輪完整預期路徑逐字相同的絕對路徑，不採信報告自帶的目錄。
    if ((captured.screenshot !== name && captured.screenshot !== file) ||
        !lstatSync(folder).isDirectory() || !lstatSync(file).isFile() ||
        captured.screenshotHash !== digest(readFileSync(file))) {
      return 'missing-evidence';
    }
  }
}
