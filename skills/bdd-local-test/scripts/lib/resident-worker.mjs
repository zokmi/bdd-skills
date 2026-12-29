import { createRequire } from 'node:module';

// 僅供 residentSession 啟動，命令由父程序透過私有 IPC 傳入。
const [entry, initialName] = process.argv.slice(2);
let name=initialName;
if (!process.send) throw Error('需要常駐 CLI 宿主');
process.once('disconnect', () => process.exit(0));
const loadStart=performance.now();
const { parseArgs, program } = createRequire(import.meta.url)(entry);

/** 僅在專屬工作端的 open 期間觀察既有 CLI 呼叫，不新增請求或保存連線資料。 */
async function timedOpen(args,fastBlank) {
  let Session;
  try { Session=createRequire(entry)('./session').Session; } catch { /* 隔離替身無 session。 */ }
  const startDaemon=Session?.startDaemon,connect=Session?.prototype?._connect;
  const timing={};
  if (typeof startDaemon!=='function' || typeof connect!=='function') {
    await program({args,embedderVersion:'0.1.25'});
    return timing;
  }
  const run=Session.prototype.run;
  let connected, listening;
  const opened=performance.now();
  Session.startDaemon=async function(...params) {
    const start=performance.now();
    const result=await startDaemon.apply(this,params);
    listening=performance.now();
    timing.daemonStartWaitMs=start-opened;
    timing.daemonReadyMs=listening-start;
    timing.listeningUtcMs=Date.now();
    return result;
  };
  Session.prototype._connect=async function(...params) {
    const start=performance.now();
    const result=await connect.apply(this,params);
    if (timing.listeningUtcMs && result.socket && connected===undefined) {
      connected=performance.now();
      timing.connectWaitMs=Math.max(0,start-listening);
      timing.cliConnectMs=connected-start;
    }
    return result;
  };
  // 僅替代這次 open 內唯一的預設空白導覽。其他命令沿用 CLI，不重送失敗的命令。
  if (fastBlank && typeof run==='function') {
    Session.prototype.run=async function(info,command,options) {
      if (this.name!==name || !listening || timing.blankProbed || !options?.json ||
          command?._?.length!==2 || command._[0]!=='goto' || command._[1]!=='about:blank') {
        return run.call(this,info,command,options);
      }
      const code="async page=>{if(page.url()!=='about:blank'||page.context().pages().length!==1||"+
        "(await page.context().cookies()).length)throw Error('blank');return true}";
      const reply=await run.call(this,info,{_:['run-code',code]},options);
      if (reply?.isError || JSON.parse(reply.text)?.result!=='true') throw Error('空白控制頁核對失敗');
      timing.blankProbed=true;
      return reply;
    };
  }
  try {
    await program({args,embedderVersion:'0.1.25'});
    if (connected!==undefined) timing.blankReadyMs=performance.now()-connected;
    return timing;
  } finally {
    if (fastBlank && typeof run==='function') Session.prototype.run=run;
    Session.startDaemon=startDaemon;
    Session.prototype._connect=connect;
  }
}

/** 同一次 close 沿用探測成功的管線，只交付一次。未連上仍由原 CLI 判定未開啟。 */
function reuseCloseSocket(timing) {
  let proto;
  try { proto=createRequire(entry)('./session').Session.prototype; }
  catch { return; }
  const stop=proto.stop;
  if (![stop,proto._stopDaemon,proto._connect,proto.canConnect].every(fn=>typeof fn==='function')) return;
  proto.stop=async function(...params) {
    if (this.name!==name || Object.hasOwn(this,'_connect') || Object.hasOwn(this,'canConnect')) {
      return stop.apply(this,params);
    }
    const start=performance.now();
    const result=await this._connect();
    timing.closeConnectMs=performance.now()-start;
    if (!result.socket) return {wasOpen:false};
    let used=false;
    try {
      this.canConnect=async()=>!used && !result.socket.destroyed;
      this._connect=async()=>{
        if (used || result.socket.destroyed) throw Error('關閉連線已失效');
        used=true;
        timing.closeSocketReused=true;
        return result;
      };
      return await stop.apply(this,params);
    } finally {
      delete this._connect;
      delete this.canConnect;
      if (!result.socket.destroyed) result.socket.destroy();
    }
  };
  return ()=>{proto.stop=stop;};
}

/** 只量測原本的 stop 訊息。寫入完成才通知宿主，連線中斷不算服務回覆。 */
async function timedClose(args,singleSocket) {
  let SocketConnection;
  try { SocketConnection=createRequire(entry)('../utils/socketConnection').SocketConnection; }
  catch { /* 隔離替身無此模組。 */ }
  const proto=SocketConnection?.prototype;
  const send=proto?.send;
  if (typeof send!=='function') {
    await program({args,embedderVersion:'0.1.25'});
    return;
  }
  const start=performance.now();
  const timing={};
  const restore=singleSocket ? reuseCloseSocket(timing) : undefined;
  let socket,original,received;
  proto.send=async function(message) {
    if (message?.method!=='stop' || socket) return send.call(this,message);
    socket=this;
    original=this.onmessage;
    this.onmessage=function(reply) {
      if (reply?.id===message.id && reply.result==='ok') received=performance.now();
      return original.call(this,reply);
    };
    const result=await send.call(this,message);
    timing.closeRequestMs=performance.now()-start;
    timing.stopUtcMs=Date.now();
    process.send({stopWritten:true,...timing});
    return result;
  };
  try {
    await program({args,embedderVersion:'0.1.25'});
    if (!socket || !timing.stopUtcMs) return;
    timing.stopAcknowledged=received!==undefined;
    if (timing.stopAcknowledged) {
      timing.serviceResponseMs=Math.max(0,received-start-timing.closeRequestMs);
      timing.closeReplyTailMs=performance.now()-received;
    }
    return timing;
  } finally {
    proto.send=send;
    restore?.();
    if (socket) socket.onmessage=original;
  }
}

/** 使用 CLI 自身的參數解析與工作階段查找，允許開啟前的唯讀清單，限制輸出大小並隔離錯誤原文。 */
async function execute(message) {
  // 綁定 Job 前只驗證私有 IPC，不執行 CLI 命令。
  if (message?.probeJob===true) return;
  const received=performance.now();
  const pipeline=Number.isSafeInteger(message?.id);
  const source=pipeline?message.source:message;
  const original = console.log;
  let text = '';
  try {
    if (!name && source.open && /^[a-zA-Z0-9_-]+$/.test(source.session??'')) name=source.session;
    if (!name) throw Error('工作端未綁定名稱');
    console.log = value => {
      if (typeof value !== 'string' || Buffer.byteLength(value) > 16 * 1024 * 1024) throw Error('CLI 輸出異常');
      text += value;
    };
    const command = typeof source === 'string' ? ['run-code',source]
      : source.list === true ? ['list']
      : source.open ? ['open','about:blank','--config='+source.open] : ['close'];
    const args = parseArgs(['-s=' + name, ...command, '--json']);
    const start = performance.now();
    const timing=source.open ? await timedOpen(args,source.fastBlank) : undefined;
    const close=source.close===true ? await timedClose(args,source.singleSocket) : undefined;
    if (!source.open && !source.close) await program({ args, embedderVersion: '0.1.25' });
    const commandMs = performance.now()-start;
    const open=source.open ? {commandMs,...timing} : undefined;
    if (pipeline) {
      // 管線直接回傳原始 CLI JSON，由宿主依序核對識別後解析，避免重複轉碼。
      if (process.exitCode || Buffer.byteLength(text)>16*1024*1024) throw Error('CLI 執行失敗');
      process.send({ok:true,id:message.id,text,cliMs:commandMs,workerMs:performance.now()-received,
        open,close});
      return;
    }
    const value = JSON.parse(text);
    if (process.exitCode || !value || typeof value !== 'object' || Array.isArray(value) || value.isError) throw Error('CLI 執行失敗');
    process.send({ ok: true, value, open, close });
  } catch {
    process.send({ ok: false });
  } finally { console.log = original; }
}

process.on('message', execute);
process.send({ready:true,loadMs:performance.now()-loadStart});
