// 队列工作者只遍历已经通过身份服务核对的个人范围，不接受客户端自报scope。
import { createHash } from 'node:crypto';

const REGISTRY_SCOPE = Object.freeze({ tenantId: 'runtime-management', userId: 'runtime-service' });

// 核对成功后记录个人范围；失败的登录和签名不会制造工作者目标。
export function trackIdentity(identity, repository) {
  const wrapped = { ...identity };
  // 回执查询仍用原身份校验，只跳过供后台扫描使用的范围登记。
  const resolveWechat = identity.resolveWechatOrUnbound || identity.resolveWechat;
  if (typeof resolveWechat === 'function') wrapped.resolveWechatStatus = input => resolveWechat.call(identity, input);
  for (const name of ['resolveSession', 'resolveWechat', 'resolveWechatOrUnbound']) {
    if(typeof identity[name]!=='function')continue;
    wrapped[name] = async (...args) => {
    const principal = await identity[name](...args); if(!principal)return principal;
    const scope = principal.scope;
    const id = createHash('sha256').update(JSON.stringify([scope.tenantId, scope.userId])).digest('hex');
      if (await repository.read(REGISTRY_SCOPE, 'runtime_scopes', id)) return principal;
    await repository.transaction(REGISTRY_SCOPE, async tx => {
      const current = await tx.get('runtime_scopes', id);
      if (!current) await tx.put('runtime_scopes', id, { scope });
    });
    return principal;
  }; }
  return wrapped;
}

// 单次遍历提供显式结果，异常只留下分类，不记录聊天和账户凭据。
export async function drainQueues({ repository, identity, core, afterScope, onError = () => {}, concurrency = 4 }, onWaitUntil) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) throw Error('队列并发配置无效');
  let afterSequence = 0, scopes = 0, resumed = 0, failed = 0;
  for (let page = 0; page < 50; page++) {
    const rows = await repository.list(REGISTRY_SCOPE, 'runtime_scopes', { afterSequence, limit: 200 });
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
      for (;;) {
      const row = rows[cursor++]; if (!row) return;
      scopes++;
      try { await identity.assertStoredScope(row.data.scope); }
      catch (error) { if(error.code!=='unauthorized'){ failed++; onError({ code: error.code || 'QUEUE_SCOPE_INVALID' }); } continue; }
      try { resumed += (await (core?.resumeQueued(row.data.scope, onWaitUntil) || [])).length; }
      catch (error) { failed++; onError({ code: error.code || 'QUEUE_RESUME_FAILED' }); }
      if (afterScope) try { await afterScope(row.data.scope); }
      catch (error) { failed++; onError({ code: error.code || 'REMINDER_SCAN_FAILED' }); }
      }
    }));
    if (rows.length < 200) return { scopes, resumed, failed };
    afterSequence = rows.at(-1).sequence;
  }
  throw Object.assign(Error('排队范围超过本次恢复预算'), { code: 'QUEUE_REGISTRY_LIMIT' });
}

// 自调度避免重叠扫描；停止时等待正在进行的一次扫描完成。
export function createQueueWorker(options) {
  const intervalMs = options.intervalMs || 1000;
  const now = options.now || Date.now;
  let stopped = true, closed = false, timer, current;
  // 心跳失败只报告运维分类，不改变已经完成的业务回执。
  async function publish(result){try{await options.onSweep?.(result);}catch{options.onError?.({code:'WORKER_HEARTBEAT_FAILED'});}return result;}
  // 手动扫描和定时扫描共享同一任务，停止会等待这份任务结束。
  function scan() {
    if (closed) return Promise.reject(Object.assign(Error('工作者已经停止'), { code: 'WORKER_STOPPED' }));
    if (current) return current;
    let waitUntil = Infinity;
    current = drainQueues(options, cutoff => {
      if (Number.isSafeInteger(cutoff)) waitUntil = Math.min(waitUntil, cutoff);
    }).then(async result => ({ result: await publish(result), waitUntil }), async error => {
      await publish({ failed: 1 });
      throw error;
    }).finally(() => { current = undefined; });
    return current;
  }

  // 只给已确认短窗截止的队首提早唤醒，租约占用仍等正常扫描。
  async function tick() {
    if (stopped) return;
    let delay = intervalMs;
    try {
      const { waitUntil } = await scan();
      delay = Math.min(intervalMs, Math.max(0, waitUntil - now()));
    } catch (error) { options.onError?.({ code: error.code || 'QUEUE_SCAN_FAILED' }); }
    if (!stopped) { timer = setTimeout(tick, delay); if (!options.keepAlive) timer.unref(); }
  }
  return {
    start() { if (closed) throw Object.assign(Error('工作者已经停止'), { code: 'WORKER_STOPPED' }); if (!stopped) return; stopped = false; timer = setTimeout(tick, 0); if (!options.keepAlive) timer.unref(); },
    async stop() { closed = true; stopped = true; clearTimeout(timer); await current; },
    async sweep() { return (await scan()).result; },
  };
}
