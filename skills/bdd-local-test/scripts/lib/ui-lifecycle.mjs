import { performance } from 'node:perf_hooks';

/** 計時只記組別與階段，不記命令、網址、回執或例外內容。 */
export function measureSession(host, group, lifecycle, startNext, previous) {
  const record = { groupId:group.scenarios[0].id, strategy:group.strategy, closed:false,
    openMs:0, waitMs:0, readyMs:0, connectMs:0, verifyMs:0, commandMs:0, commands:0, closeMs:0 };
  lifecycle.push(record);
  /** 失敗也保留已耗時間。 */
  async function timed(key, fn) {
    const start = performance.now();
    try { return await fn(); }
    finally { record[key] += performance.now() - start; }
  }
  /** 僅允許前組順利關閉後開始實際核對。 */
  async function ready() {
    if (previous && !await timed('waitMs', () => previous)) throw Error('前組未完成，取消預開');
    return timed('readyMs', () => host.ready());
  }
  /** 具名瀏覽器各自持有原執行端，命令計時包含導覽及核對內的呼叫。 */
  async function openBlank(name) {
    const session = await timed('openMs', () => host.openBlank(name));
    /** 合併關閉與一般命令各計一次，不重複累計。 */
    function command(method,args) {
      record.commands++;
      return timed('commandMs', () => session[method](...args));
    }
    return {
      get name() { return session.name; },
      run:(...args)=>command('run',args),
      ...(typeof session.finish==='function'?{finish:(...args)=>command('finish',args)}:{}),
      async close() {
        await timed('closeMs', () => session.close());
        record.closed = true;
      },
    };
  }
  /** 導覽成功才預約下一個空白頁。 */
  async function connect(...args) {
    await timed('connectMs', () => host.connect(...args));
    startNext();
  }
  if (![host.ready,host.openBlank,host.connect].every(fn => typeof fn === 'function')) throw Error('缺少工作階段回呼');
  const wrapped = { ...host, ready, openBlank, connect };
  if (typeof host.verify === 'function') wrapped.verify = (...args) => timed('verifyMs', () => host.verify(...args));
  if (typeof host.evidence?.verifyHost === 'function') {
    wrapped.evidence = { ...host.evidence, verifyHost:(...args) => timed('verifyMs', () => host.evidence.verifyHost(...args)) };
  }
  return wrapped;
}
