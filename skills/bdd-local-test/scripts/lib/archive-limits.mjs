export const entryLimit = 20000;
export const byteLimit = 4 * 1024 ** 3;
export const manifestLimit = 8 * 1024 ** 2;

export function sequentialReadOptions(size) {
  return size >= 8 * 1024 ** 2 ? { highWaterMark: 1024 ** 2 } : undefined;
}

export function isSafePathComponent(name) {
  return typeof name === 'string' && !!name && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) &&
    !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(name);
}

export function safePathComponent(name) {
  if (!isSafePathComponent(name)) {
    throw new Error('封存含不安全的路徑：' + name);
  }
  return name;
}
/** 拒收誤放在任何封存層級的測資索引、鎖檔及寫入暫存。 */
export function rejectFixtureCache(name) {
  if (/(?:^|[\\/])bdd-skills-fixtures-v1(?:[\\/]|$)|\.bddfixture(?:[.\\/]|$)/i.test(name)) {
    throw new Error('不可封存私有測資索引');
  }
}
