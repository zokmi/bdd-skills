import { randomUUID } from 'node:crypto';

/** 在具名 CLI 內固定空白控制頁，僅允許一個附屬 Context。 */
async function dispatch(anchor, token, viewport, action, create) {
  const root=anchor.context();
  const browser=root.browser();
  if (anchor.url()!=='about:blank' || root.pages().length!==1 || (await root.cookies()).length) throw Error('控制頁變動');
  const owned=()=>browser.contexts().filter(c=>c!==root);
  if (create) {
    if (owned().length) throw Error('仍有使用中的 Context');
    let ctx;
    try { ctx=await browser.newContext({viewport,deviceScaleFactor:1,serviceWorkers:'block',acceptDownloads:false}); }
    catch {
      if (!action && !owned().length) return {unavailable:token};
      throw Error('Context 建立失敗');
    }
    const page=await ctx.newPage();
    if (owned().length!==1 || page.url()!=='about:blank' || ctx.pages().length!==1 || (await ctx.cookies()).length) {
      throw Error('非空白 Context');
    }
    ctx.__bddLease=token;
    if (!action) return token;
  }
  const [ctx]=owned();
  if (owned().length!==1 || ctx.__bddLease!==token || ctx.pages().length!==1) throw Error('Context 身分不符');
  if (action==='close') {
    await ctx.close();
    if (owned().length) throw Error('Context 未釋放');
    return token;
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

/** 在一輪內循序借用專屬 CLI。僅首次操作之前的建立失敗可在確認清理後回退。 */
export async function withBrowserContexts({openBrowser,viewport},use) {
  if (typeof openBrowser!=='function' || typeof use!=='function' ||
      ![viewport?.width,viewport?.height].every(n=>Number.isInteger(n)&&n>0&&n<=8192)) throw Error('瀏覽器設定不符');
  const dimensions=JSON.stringify({width:viewport.width,height:viewport.height});
  const names=new Set();
  let owner,scope,emergency,busy=false,disabled=false,ended=false,failed=false;

  /** 清理失敗禁止再借用或切換執行端。 */
  async function retire() {
    disabled=true;
    if (emergency) await emergency();
    if (!owner) return;
    const current=owner;
    owner=undefined;
    try { await current.close(); }
    catch (error) { failed=true; throw error; }
  }

  /** 由已認領票據的 openBlank 呼叫，fallback 必須是原本的 v5.27 獨立執行端。 */
  async function open(group,ticket,fallback) {
    const name=ticket.session;
    const key=scopeOf(group,ticket);
    if (ended || busy || failed || names.has(name.toLowerCase()) || typeof fallback!=='function') throw Error('Context 無法借用');
    busy=true;
    names.add(name.toLowerCase());
    const token=randomUUID();
    const prefix='async page=>('+dispatch.toString()+')(page,'+JSON.stringify(token)+','+dimensions+',';
    /** 僅接受可信宿主的固定函式，禁止傳入外部腳本。 */
    let create=true;
    async function send(action) {
      const value=await owner.run('run-code',prefix+action+','+create+')');
      create=false;
      return value;
    }
    /** 核對建立及關閉回傳的隨機識別。 */
    async function control(action) {
      if (JSON.parse((await send(action)).result)!==token) throw Error('Context 回執不符');
    }
    if (key && !disabled && (!scope || key===scope)) {
      scope=key;
      const first=!owner;
      owner ??= await openBrowser();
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
      const standalone=await fallback(name);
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
    let pending=false,closing;
    return {
      name,mode:'context',
      /** 僅限本次借用，錯誤後禁止重送。 */
      async run(command,source,...rest) {
        if (ended || failed || pending || closing || command!=='run-code' || rest.length ||
            typeof source!=='string' || !source.trim()) throw Error('Context 命令不符');
        pending=true;
        try { return await send('('+source+')'); }
        catch (error) { failed=true; throw error; }
        finally { pending=false; }
      },
      /** 先驗回執再釋放借用權，失敗由外層回收程序。 */
      close() {
        return closing??=(async()=>{
          if (pending) throw Error('命令尚未完成');
          if (!failed && !create) await control('"close"');
          busy=false;
        })();
      },
    };
  }
  let result,problem;
  try {
    result=await use({open});
    if (busy || failed) throw Error('Context 未正常完成');
  } catch (error) { problem=error instanceof Error?error:Error('Context 中斷'); }
  ended=true;
  try { await retire(); }
  catch (cleanup) {
    if (problem) {
      const error=new AggregateError([problem,cleanup],'執行與程序清理均失敗');
      if (Array.isArray(problem.completed)) error.completed=problem.completed;
      throw error;
    }
    throw cleanup;
  }
  if (problem) throw problem;
  return result;
}
