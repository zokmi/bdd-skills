import { createRequire } from 'node:module';

// 僅供 residentSession 啟動，命令由父程序透過私有 IPC 傳入。
const [entry, name] = process.argv.slice(2);
if (!process.send) throw Error('需要常駐 CLI 宿主');
const { parseArgs, program } = createRequire(import.meta.url)(entry);
process.once('disconnect', () => process.exit(0));

/** 使用 CLI 自身的參數解析與工作階段查找，限制輸出大小並隔離錯誤原文。 */
async function execute(message) {
  const received=performance.now();
  const pipeline=Number.isSafeInteger(message?.id);
  const source=pipeline?message.source:message;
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
    const start = performance.now();
    await program({ args, embedderVersion: '0.1.25' });
    const commandMs = performance.now()-start;
    if (pipeline) {
      // 管線直接回傳原始 CLI JSON，由宿主依序核對識別後解析，避免重複轉碼。
      if (process.exitCode || Buffer.byteLength(text)>16*1024*1024) throw Error('CLI 執行失敗');
      process.send({ok:true,id:message.id,text,cliMs:commandMs,workerMs:performance.now()-received,
        open:source.open ? {commandMs} : undefined});
      return;
    }
    const value = JSON.parse(text);
    if (process.exitCode || !value || typeof value !== 'object' || Array.isArray(value) || value.isError) throw Error('CLI 執行失敗');
    process.send({ ok: true, value, open:source.open ? { commandMs } : undefined });
  } catch {
    process.send({ ok: false });
  } finally { console.log = original; }
}

process.on('message', execute);
