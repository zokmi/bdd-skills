import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compileWindowsTool, temporaryWindowsTool, windowsCompiler, windowsCompilerArgs } from './windows-compiler.mjs';

const name='resident-job';
const source=fileURLToPath(new URL('./resident-job.cs',import.meta.url));
const references=['System.dll','System.Core.dll'];
const maxBytes=256*1024;
let pending;

/** 計算內容摘要。回執必須由可信宿主傳入，不能取自待驗證的快取目錄。 */
function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 逐塊雜湊大型 Framework 組件，避免多份完整檔案同時佔用宿主記憶體。 */
function fileDigest(file,buffer) {
  const hash=createHash('sha256');
  const fd=fs.openSync(file,'r');
  try {
    for (;;) {
      const size=fs.readSync(fd,buffer,0,buffer.length,null);
      if (!size) return hash.digest('hex');
      hash.update(buffer.subarray(0,size));
    }
  } finally { fs.closeSync(fd); }
}

/** 由工具來源、平台、編譯選項、編譯器與實際參考組件建立版本識別。 */
function fingerprint(buffer) {
  const compiler=windowsCompiler(name);
  const files=[source,compiler,...['mscorlib.dll',...references].map(file=>path.join(path.dirname(compiler),file))];
  if (fs.existsSync(compiler+'.config')) files.push(compiler+'.config');
  // 依固定順序使用同一緩衝區，僅雜湊此次實際讀取的內容。
  return digest(JSON.stringify([1,process.arch,compiler,windowsCompilerArgs(references),
    files.map(file=>fileDigest(file,buffer))]));
}

/** 僅接受本機宿主預先建立的實體目錄。 */
function cacheRoot(directory) {
  if (typeof directory!=='string' || !/^[A-Za-z]:[\\/]/.test(directory)) return;
  const root=path.resolve(directory);
  if (fs.lstatSync(root).isDirectory() && fs.realpathSync.native(root).toLowerCase()===root.toLowerCase()) return root;
}

/** 僅使用已核對的記憶體副本，拒絕連結、過大檔案或失效的回執。 */
function readArtifact(root,key,receipt) {
  if (receipt?.key!==key || typeof receipt.digest!=='string' || !/^[0-9a-f]{64}$/.test(receipt.digest)) return;
  const file=path.join(root,receipt.digest+'.bin');
  const stat=fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink!==1 || stat.size===0 || stat.size>maxBytes) return;
  const bytes=fs.readFileSync(file);
  if (bytes.length===stat.size && digest(bytes)===receipt.digest) return bytes;
}

/** 快取只是加速用途。讀取或保存失敗時仍使用本機編譯結果，不覆寫既有檔案。 */
async function prepare(cache) {
  let root,key,buffer;
  if (cache) {
    try {
      root=cacheRoot(cache.directory);
      if (root) {
        buffer=Buffer.allocUnsafe(1024*1024);
        key=fingerprint(buffer);
        const bytes=readArtifact(root,key,cache.receipt);
        if (bytes) {
          const exe=temporaryWindowsTool(name);
          fs.writeFileSync(exe,bytes,{flag:'wx'});
          return {exe,state:'hit',compileMs:0,receipt:{key,digest:cache.receipt.digest}};
        }
      }
    } catch { /* 目錄不存在、檔案不可用或無法還原，改由編譯器建立。 */ }
  }
  const start=performance.now();
  const exe=await compileWindowsTool(name,source,references);
  const compileMs=performance.now()-start;
  if (root && key) {
    if (fingerprint(buffer)!==key) throw Error('監控工具編譯期間來源已改變');
    try {
      const bytes=fs.readFileSync(exe);
      if (bytes.length>0 && bytes.length<=maxBytes) {
        const receipt={key,digest:digest(bytes)};
        const file=path.join(root,receipt.digest+'.bin');
        try { fs.writeFileSync(file,bytes,{flag:'wx'}); }
        catch (error) { if (error.code!=='EEXIST' || !readArtifact(root,key,receipt)) throw error; }
        return {exe,state:'miss',compileMs,receipt};
      }
    } catch { /* 快取無法發布時使用本次新編譯的專屬執行檔。 */ }
  }
  return {exe,state:cache?'bypass':'off',compileMs};
}

/** 同一宿主只需一份工具。第一次的快取設定決定回執歸屬，失敗後允許重新準備。 */
export async function prepareResidentTool(cache,metrics) {
  const start=performance.now();
  const reused=Boolean(pending);
  pending??=prepare(cache).catch(error=>{pending=undefined;throw error;});
  const tool=await pending;
  /** 本次準備工具的總毫秒數，包含核對、編譯或等待同宿主首次準備。 */
  metrics.jobToolMs=performance.now()-start;
  /** 本次實際編譯毫秒數，命中或同宿主重用為零。 */
  metrics.jobCompileMs=reused?0:tool.compileMs;
  /** off 未啟用、miss 已建立、hit 已命中、bypass 未保存、memory 同宿主重用。 */
  metrics.jobCacheState=reused?'memory':tool.state;
  /** 可信宿主留存的來源識別 key 及產物摘要 digest，不包含執行檔路徑。 */
  if (tool.receipt) metrics.jobCacheReceipt=Object.freeze({...tool.receipt});
  return tool.exe;
}
