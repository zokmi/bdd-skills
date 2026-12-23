import { createRequire } from 'node:module';

// 僅供 residentSession 啟動，命令由父程序透過私有 IPC 傳入。
const [entry, name] = process.argv.slice(2);
if (!process.send) throw Error('需要常駐 CLI 宿主');
const { parseArgs, program } = createRequire(import.meta.url)(entry);
process.once('disconnect', () => process.exit(0));

/** 使用 CLI 自身的參數解析與工作階段查找，限制輸出大小並隔離錯誤原文。 */
async function execute(source) {
  const original = console.log;
  let text = '';
  try {
    console.log = value => {
      if (typeof value !== 'string' || Buffer.byteLength(value) > 16 * 1024 * 1024) throw Error('CLI 輸出異常');
      text += value;
    };
    const command = typeof source === 'string' ? ['run-code',source]
      : source.open ? ['open','about:blank','--config='+source.open] : ['close'];
    const args = parseArgs(['-s=' + name, ...command, '--json']);
    await program({ args, embedderVersion: '0.1.25' });
    const value = JSON.parse(text);
    if (process.exitCode || !value || typeof value !== 'object' || Array.isArray(value) || value.isError) throw Error('CLI 執行失敗');
    process.send({ ok: true, value });
  } catch {
    process.send({ ok: false });
  } finally { console.log = original; }
}

process.on('message', execute);
