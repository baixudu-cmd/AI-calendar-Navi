// 可选分段计时只报告固定阶段、耗时和哈希轮次，不保存原话、工具参数或账户资料。
const PHASES = new Set(['request.total','accept','queue.wait','state.reserve','state.guard','calendar.bind','calendar.read','calendar.write','model.authorize','model','decision','reply','analysis','state.save','receipt.save','business',
  'todos.read','todos.write','reminders.read','reminders.write','experience.read','experience.write']);

// 观察器故障不能改变业务结果，调用方可用onError记录固定诊断而非原始异常。
export function createTurnTiming({ turnId, onTiming, onError = () => {}, monotonic = () => performance.now() }) {
  const enabled = typeof onTiming === 'function', origin = enabled ? monotonic() : 0;
  // 只发送闭合指标；观察器不能通过修改指标对象影响本轮执行。
  function publish(phase, startedMs, endedMs, outcome) {
    if (!enabled || !PHASES.has(phase) || !Number.isFinite(startedMs) || !Number.isFinite(endedMs) || endedMs < startedMs) return;
    const metric = Object.freeze({ turnId, phase, startedMs, endedMs, durationMs: endedMs - startedMs, outcome });
    const failed = () => { try { onError(Object.assign(Error('耗时观察器未完成'), { code: 'TIMING_OBSERVER_FAILED' })); } catch {} };
    try { const result = onTiming(metric); if (result && typeof result.then === 'function') Promise.resolve(result).catch(failed); } catch { failed(); }
  }
  // 真实阶段使用单调时钟，await与失败均保留同一执行语义。
  async function measure(phase, action) {
    if (!enabled) return action();
    const started = monotonic() - origin; let outcome = 'succeeded';
    try { return await action(); } catch (error) { outcome = 'failed'; throw error; }
    finally { publish(phase, started, monotonic() - origin, outcome); }
  }
  // 持久队列等待按原接收时间计算，可覆盖进程重启；负起点表示等待早于本次进程观察。
  function queueWait(acceptedAt, startedAt) {
    if (!enabled) return;
    const duration = Date.parse(startedAt) - Date.parse(acceptedAt), ended = monotonic() - origin;
    if (Number.isFinite(duration) && duration >= 0) publish('queue.wait', ended - duration, ended, 'succeeded');
  }
  return { measure, queueWait };
}
