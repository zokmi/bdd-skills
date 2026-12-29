import { promisify } from 'node:util';
import { childEnvironment } from './child-environment.mjs';

const installed = new WeakSet();
const preload = '--import=' + new URL('./windows-background-entry.mjs', import.meta.url).href;

/** 僅在專用程序內補上建立視窗的選項，保留 Node 的選用引數、回呼及 Promise 介面。 */
function hiddenLaunch(launch, shellCommand, includePromise = true) {
  function hidden(...args) {
    const index = !shellCommand && Array.isArray(args[1]) ? 2 : 1;
    const options = args[index];
    if (typeof options === 'function') args.splice(index, 0, { windowsHide:true });
    else if (options == null || (typeof options === 'object' && !Array.isArray(options))) {
      args[index] = { ...options, windowsHide:true };
    }
    return Reflect.apply(launch, this, args);
  }
  // promisify 可能已替自訂版本加上指向自己的符號，僅處理一層。
  const custom = includePromise && launch[promisify.custom];
  if (custom) hidden[promisify.custom] = hiddenLaunch(custom, shellCommand, false);
  return hidden;
}

/** Windows 的專用服務、瀏覽器或測試宿主在載入相依套件之前啟用，每個模組只設定一次。 */
export function protectLaunches(api, platform = process.platform) {
  if (platform !== 'win32' || installed.has(api)) return;
  for (const name of ['spawn', 'spawnSync', 'fork', 'execFile', 'execFileSync', 'exec', 'execSync']) {
    api[name] = hiddenLaunch(api[name], name === 'exec' || name === 'execSync');
  }
  installed.add(api);
}

/** Playwright CLI 另起 Node 常駐程序，僅沿這條程序鏈傳遞固定的預載網址。 */
export function browserEnvironment(env, platform = process.platform) {
  const copy = childEnvironment(env);
  if (platform !== 'win32') return copy;
  let options = '';
  for (const key of Object.keys(copy)) {
    if (key.toUpperCase() !== 'NODE_OPTIONS') continue;
    options ||= copy[key];
    delete copy[key];
  }
  copy.NODE_OPTIONS = options.split(/\s+/).includes(preload) ? options : [options, preload].filter(Boolean).join(' ');
  return copy;
}
