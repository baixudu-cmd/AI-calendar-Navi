// 观察器只提交组件、耗时和错误分类，记录失败不覆盖已有的业务结果。
import { randomUUID } from 'node:crypto';

// 只接收宿主错误code，不复制供应商错误正文或堆栈。
function category(error) { return /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.code || '') ? error.code : 'OPERATION_FAILED'; }

// 包装现有调用而不重试，未知发送与执行结果保留为未知。
export function createObserver({ operations, now = Date.now, onError = () => {} }) {
  return async (scope, component, call) => {
    const start = now(); let result, failure;
    try { result = await call(); return result; }
    catch (error) { failure = error; throw error; }
    finally {
      const idle = !failure && (component === 'queue' && Array.isArray(result) && !result.length || ['reminder', 'briefing'].includes(component) && !result?.sent && !result?.uncertain);
      if (operations && !idle) {
        const values = Array.isArray(result) ? result : [result];
        const outcome = values.some(value => value?.uncertain || value?.status === 'uncertain') ? 'uncertain' : failure || values.some(value => value?.ok === false || value?.failed) ? 'failed' : 'succeeded';
        try { await operations.record(scope, { operationId: randomUUID(), component, outcome, durationMs: Math.max(0, Math.round(now() - start)), ...(failure ? { errorCode: category(failure) } : {}) }); }
        catch { onError({ code: 'OPERATIONS_RECORD_FAILED' }); }
      }
    }
  };
}
