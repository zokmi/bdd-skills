import { randomUUID } from 'node:crypto';
import { residentJobScope } from './resident-job.mjs';
import { guardedFallback, fallbackWorkers } from './resident-cli.mjs';

/** 在具名 CLI 內固定空白控制頁，僅允許一個附屬 Context。 */
async function dispatch(anchor, token, viewport, action, create, finish, next, checkBlank) {
  const root=anchor.context();
  const browser=root.browser();
  /** 合併命令仍須在操作後重新確認控制頁。 */
  async function checkRoot() {
    if (anchor.url()!=='about:blank' || root.pages().length!==1 || root.pages()[0]!==anchor ||
        (await root.cookies()).length) throw Error('控制頁變動');
  }
  await checkRoot();
  const owned=()=>browser.contexts().filter(c=>c!==root);
  /** 只建立空白頁，不載入下組設定或導覽。 */
  async function blank(id) {
    if (owned().length) throw Error('仍有使用中的 Context');
    let ctx;
    try { ctx=await browser.newContext({viewport,deviceScaleFactor:1,serviceWorkers:'block',acceptDownloads:false}); }
    catch {
      if (!owned().length) return false;
      throw Error('Context 建立失敗');
    }
    const page=await ctx.newPage();
    if (owned().length!==1 || page.url()!=='about:blank' || ctx.pages().length!==1 || (await ctx.cookies()).length) {
      throw Error('非空白 Context');
    }
    ctx.__bddLease=id;
    return true;
  }
  if (create) {
    if (!await blank(token)) {
      if (!action) return {unavailable:token};
      throw Error('Context 建立失敗');
    }
    if (!action) return token;
  }
  const [ctx]=owned();
  if (owned().length!==1 || ctx.__bddLease!==token || ctx.pages().length!==1) throw Error('Context 身分不符');
  if (checkBlank && (ctx.pages()[0].url()!=='about:blank' || (await ctx.cookies()).length)) throw Error('預建頁已變動');
  if (action==='close' || finish) {
    const value=finish ? await action(ctx.pages()[0]) : null;
    if (finish) await checkRoot();
    if (owned().length!==1 || owned()[0]!==ctx || ctx.pages().length!==1 || ctx.__bddLease!==token) {
      throw Error('Context 結束狀態不符');
    }
    await ctx.close();
    if (owned().length) throw Error('Context 未釋放');
    if (!finish) return token;
    const available=next ? await blank(next) : false;
    return {released:token,next,available,value:value??null};
  }
  return action(ctx.pages()[0]);
}

/** 只有核准匿名檢視、未送出的草稿及同源導覽可以共用程序。 */
function scopeOf(group, ticket) {
  const first=group.scenarios[0];
  if (!first || first.id!==ticket.groupId || first.version!==ticket.version ||
      ![ticket.runId,ticket.session,first.version,first.tenant,first.isolationId].every(x=>typeof x==='string' && x)) {
    throw Error('Context 票據不符');
  }
  const {origin,hostname}=new URL(first.url);
  if (hostname!=='127.0.0.1' || !/^https?:/.test(origin)) throw Error('只限本機前台');
  if (!group.scenarios.every(s=>s.role==='anonymous' && ['read','navigate','draft','loginView'].includes(s.kind) &&
      s.url===first.url && (!s.endUrl || new URL(s.endUrl).origin===origin) &&
      s.tenant===first.tenant && s.version===first.version && s.isolationId===first.isolationId)) return;
  return JSON.stringify([ticket.runId,origin,first.version,first.tenant,first.isolationId]);
}

/** 在一輪內循序借用專屬 CLI。僅下一組尚未操作且確認清理後可回退，不重播已完成組。 */
export async function withBrowserContexts({openBrowser,viewport,combineClose=false,prepareFirst,prewarmFallback=false},use) {
  if (typeof prewarmFallback!=='boolean' || typeof combineClose!=='boolean' || typeof openBrowser!=='function' || typeof use!=='function' ||
      (prepareFirst!==undefined && typeof prepareFirst!=='function') ||
      ![viewport?.width,viewport?.height].every(n=>Number.isInteger(n)&&n>0&&n<=8192)) throw Error('瀏覽器設定不符');
  const dimensions=JSON.stringify({width:viewport.width,height:viewport.height});
  const names=new Set();
  const jobs=residentJobScope();
  const workers=prewarmFallback ? fallbackWorkers() : undefined;
  let guardStandalone=false;
  let owner,scope,emergency,reserved,busy=false,disabled=false,ended=false,failed=false;

  /** 同時啟動空白控制頁及獨立準備，收齊兩邊結果後才放行或回收。 */
  async function warmup() {
    const start=performance.now();
    let ready,begin,end;
    const [browser,preparation]=await Promise.allSettled([
      Promise.resolve().then(()=>jobs.launch(openBrowser)).finally(()=>{ready=performance.now();}),
      Promise.resolve().then(()=>{
        begin=performance.now();
        return prepareFirst();
      }).finally(()=>{end=performance.now();}),
    ]);
    if (browser.status==='rejected') {
      if (preparation.status==='rejected') {
        throw new AggregateError([browser.reason,preparation.reason],'CLI 預熱及首案準備均失敗');
      }
      throw browser.reason;
    }
    owner=browser.value;
    if (!owner || typeof owner.close!=='function' || typeof owner.run!=='function' ||
        typeof owner.name!=='string' || !owner.name) throw Error('預熱控制端不符');
    if (preparation.status==='rejected') throw preparation.reason;
    return [preparation.value,{
      /** 空白控制頁啟動總毫秒數。 */
      openMs:ready-start,
      /** 獨立準備執行毫秒數。 */
      prepareMs:end-begin,
      /** 兩項工作同時執行的毫秒數。 */
      overlapMs:Math.max(0,Math.min(ready,end)-begin),
      /** 準備完成後仍須等待 CLI 的毫秒數。 */
      waitMs:Math.max(0,ready-end),
    }];
  }

  /** 清理失敗禁止再借用或切換執行端。 */
  async function retire() {
    disabled=true;
    if (emergency) await emergency();
    if (!owner) return;
    const current=owner;
    owner=undefined;
    try {
      if (!ended) workers?.prepare(current);
      await current.close();
      guardStandalone=current.metrics?.jobDrained===true;
    }
    catch (error) { failed=true; throw error; }
  }

  /** 由已認領票據的 openBlank 呼叫，fallback 必須是原本的 v5.27 獨立執行端。 */
  async function open(group,ticket,fallback,reserve=false) {
    const name=ticket.session;
    const key=scopeOf(group,ticket);
    if (ended || busy || failed || names.has(name.toLowerCase()) || typeof fallback!=='function' ||
        typeof reserve!=='boolean' || (reserve && !combineClose)) throw Error('Context 無法借用');
    busy=true;
    names.add(name.toLowerCase());
    const prepared=Boolean(reserved);
    const token=reserved??randomUUID();
    reserved=undefined;
    const prefix='async page=>('+dispatch.toString()+')(page,'+JSON.stringify(token)+','+dimensions+',';
    let create=!prepared,checkBlank=prepared;
    /** 僅接受可信宿主的固定函式，禁止傳入外部腳本。 */
    async function send(action,finish=false,next=null) {
      const args=[create,finish,JSON.stringify(next),checkBlank].join(',');
      const value=await owner.run('run-code',prefix+action+','+args+')');
      create=false;
      checkBlank=false;
      return value;
    }
    /** 核對建立及關閉回傳的隨機識別。 */
    async function control(action) {
      if (JSON.parse((await send(action)).result)!==token) throw Error('Context 回執不符');
    }
    if (key && !disabled && (!scope || key===scope)) {
      const first=!scope;
      scope=key;
      owner ??= await jobs.launch(openBrowser);
      if (names.has(owner.name.toLowerCase())) throw Error('控制與操作名稱重複');
      if (first) {
        const receipt=JSON.parse((await send('null')).result);
        if (receipt?.unavailable===token && Object.keys(receipt).length===1) {
          try { await retire(); }
          catch (cleanup) { throw new AggregateError([Error('Context 不可用'),cleanup],'Context 建立與清理失敗'); }
        } else if (receipt!==token) throw Error('Context 建立回執不符');
      }
    } else await retire();
    if (disabled) {
      const standalone=guardStandalone ? await jobs.launch(()=>guardedFallback(name,fallback,workers)) : await fallback(name);
      if (reserve && guardStandalone) workers?.prepare(standalone);
      let closing;
      /** 宿主中斷時仍要回收獨立執行端。 */
      function close() {
        return closing??=Promise.resolve().then(()=>standalone.close()).then(()=>{busy=false;emergency=undefined;});
      }
      emergency=close;
      return {name:standalone.name,mode:'standalone',get metrics(){return standalone.metrics;},run:(...args)=>{
        if (closing || ended) throw Error('獨立工作階段已關閉');
        return standalone.run(...args);
      },close};
    }
    let pending=false,closing,released=false;
    /** 僅限本次借用，最後命令須同時核實釋放與預建回執，失敗禁止回放。 */
    async function invoke(final,command,source,...rest) {
      if (ended || failed || pending || closing || released || command!=='run-code' || rest.length ||
          typeof source!=='string' || !source.trim()) throw Error('Context 命令不符');
      pending=true;
      try {
        const next=final && reserve ? randomUUID() : null;
        const reply=await send('('+source+')',final,next);
        if (!final) return reply;
        const row=JSON.parse(reply.result);
        if (row?.released!==token || row.next!==next || typeof row.available!=='boolean' ||
            (!next && row.available) || !Object.hasOwn(row,'value')) throw Error('Context 結束回執不符');
        released=true;
        if (row.available) reserved=next;
        else if (next) await retire();
        return {...reply,result:JSON.stringify(row.value)};
      } catch (error) { failed=true; throw error; }
      finally { pending=false; }
    }
    return {
      name,mode:'context',prepared,
      run:invoke.bind(null,false),
      ...(combineClose?{finish:invoke.bind(null,true)}:{}),
      /** 先驗回執再釋放借用權，失敗由外層回收程序。 */
      close() {
        return closing??=(async()=>{
          if (pending) throw Error('命令尚未完成');
          if (!failed && !create && !released) await control('"close"');
          busy=false;
        })();
      },
    };
  }
  let result,problem;
  /** 最後一組已釋放 Context 後，可提前關閉控制端，未歸還時不得使用。 */
  async function finishBrowser() {
    if (ended || busy || reserved || failed || disabled || !owner) throw Error('控制端尚不可結束');
    ended=true;
    await retire();
  }
  try {
    const pool={open,finishBrowser};
    result=prepareFirst ? await use(pool,...await warmup()) : await use(pool);
    if (busy || failed) throw Error('Context 未正常完成');
  } catch (error) { problem=error instanceof Error?error:Error('Context 中斷'); }
  ended=true;
  for (const cleanup of [retire,workers?.close,jobs.close]) {
    if (!cleanup) continue;
    try { await cleanup(); }
    catch (error) {
      const failure=error instanceof Error ? error : Error('程序清理失敗',{cause:error});
      if (!problem) { problem=failure; continue; }
      const combined=new AggregateError([problem,failure],'執行與程序清理均失敗');
      if (Array.isArray(problem.completed)) combined.completed=problem.completed;
      problem=combined;
    }
  }
  if (problem) throw problem;
  return result;
}
