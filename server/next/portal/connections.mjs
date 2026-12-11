// 日历授权先暂存加密凭据，再按稳定请求登记；中断重试不会重复生成账户。
import {assertPersonalOpenInTransaction} from '../product/personal-contracts.mjs';
import { randomUUID } from 'node:crypto';
import { PortalError, publicError } from './contracts.mjs';

const RECORDS = 'portal_connections', POINTER = 'portal_connection_pointer';

// 会话只返回连接进度，临时密码和OAuth令牌留在服务器加密仓库。
export function createConnectionFlows({ repository, secretStore, calendars, authorize, clock = Date.now }) {
  // 所有连接操作重新核对已验证身份与本人暂停状态。
  async function actor(scope, context) { await authorize(scope, context); }
  // 已经开始的网络登记受短租约保护，重复提交只得到正在处理提示。
  async function begin(scope, provider, context) {
    await actor(scope, context);
    return repository.transaction(scope, async tx => {
      await assertPersonalOpenInTransaction(tx);
      const pointer = await tx.get(POINTER, 'last'), previous = pointer && await tx.get(RECORDS, pointer.data.id);
      if (previous && (previous.data.status === 'processing' || previous.data.status === 'exchanging' && previous.data.until > clock())) throw new PortalError('CONNECTION_BUSY', '我正在连接这个账户，请稍等。');
      if (previous && ['awaiting', 'staged', 'exchanging'].includes(previous.data.status)) await tx.put(RECORDS, previous.id, { ...previous.data, status: 'superseded' }, { expectedRevision: previous.revision });
      const id = 'connection_' + randomUUID();
      await tx.put(RECORDS, id, { provider, status: 'awaiting', at: clock(), until: clock() + 300000, retryable: false }, { expectedRevision: 0 });
      await tx.put(POINTER, 'last', { id }, { expectedRevision: pointer?.revision || 0 }); return id;
    });
  }
  // 修改进度必须仍属于当前连接，旧页面和迟到回调不能完成新流程。
  async function change(scope, id, update) {
    return repository.transaction(scope, async tx => {
      await assertPersonalOpenInTransaction(tx);
      const row = await tx.get(RECORDS, id), pointer = await tx.get(POINTER, 'last');
      if (!row || pointer?.data.id !== id || ['superseded', 'cancelled'].includes(row.data.status)) throw new PortalError('CONNECTION_EXPIRED', '这次连接已经结束，请重新打开日历设置。');
      return tx.put(RECORDS, id, update(row.data), { expectedRevision: row.revision });
    });
  }
  // 交换授权码前持久记录已开始，进程中断后不会自动再次使用一次性code。
  async function exchanging(scope, id, context) { await actor(scope, context); await change(scope, id, data => { if (data.status !== 'awaiting' || data.until <= clock()) throw new PortalError('CONNECTION_EXPIRED', '飞书授权已过期，请重新连接。'); return { ...data, status: 'exchanging', until: clock() + 60000 }; }); }
  // 凭据只保存到加密临时槽；授权参数与日历账户名称均不进入运行日志。
  async function stage(scope, id, payload, context) {
    await actor(scope, context); const row = await repository.read(scope, RECORDS, id);
    if (!row || !['awaiting', 'exchanging'].includes(row.data.status)) throw new PortalError('CONNECTION_EXPIRED', '连接已结束，请重新开始。');
    await secretStore.set(scope, 'portal-connection:' + id, payload);
    await change(scope, id, data => ({ ...data, status: 'staged', retryable: true }));
    return finish(scope, id, context);
  }
  // 登记只发现目录，不创建、修改或删除日程，重启后使用同一个requestId核对结果。
  async function finish(scope, id, context) {
    await actor(scope, context);
    const row = await change(scope, id, data => {
      if (data.status === 'completed') return data;
      if (!['staged', 'failed', 'processing'].includes(data.status) || !data.retryable || data.status === 'processing' && data.until > clock()) throw new PortalError('CONNECTION_BUSY', '这次连接仍在处理，请稍后核对。');
      return { ...data, status: 'processing', until: clock() + 60000 };
    });
    if (row.data.status === 'completed') return row.data;
    const payload = await secretStore.get(scope, 'portal-connection:' + id);
    if (!payload?.credentials) throw new PortalError('CONNECTION_EXPIRED', '连接资料已过期，请重新授权。');
    try {
      await actor(scope, context);
      const result = await calendars.registerAccount(scope, payload, { requestId: id });
      await change(scope, id, data => ({ ...data, status: 'completed', accountId: result.account.id, completedAt: clock(), retryable: false, cleanupPending: true }));
      // 登记成功后不因临时密文清理失败反转成功事实。
      try { await secretStore.set(scope, 'portal-connection:' + id, { retired: true }); await change(scope, id, data => ({ ...data, cleanupPending: false })); } catch { /* cleanupPending保留清理未确认事实，日历账户仍然已连接。 */ }
      return { status: 'completed', accountId: result.account.id };
    } catch (error) {
      const exposed = publicError(error), retryable = !['AUTH_REQUIRED', 'ACCOUNT_REVOKED', 'ACCOUNT_PAUSED'].includes(error.code);
      await change(scope, id, data => ({ ...data, status: 'failed', code: exposed.code, message: exposed.message, retryable, until: 0 }));
      if (!retryable) await secretStore.set(scope, 'portal-connection:' + id, { retired: true });
      throw exposed;
    }
  }
  // 取消或上游拒绝授权不改变已经登记的日历。
  async function failed(scope, id, message, code = 'CONNECTION_CANCELLED') { await change(scope, id, data => ({ ...data, status: 'failed', message, code, retryable: false, until: 0 })); await secretStore.set(scope, 'portal-connection:' + id, { retired: true }); }
  // 展示连接状态时排除所有凭据和内部请求编号。
  async function latest(scope) {
    const pointer = await repository.read(scope, POINTER, 'last'), row = pointer && await repository.read(scope, RECORDS, pointer.data.id); if (!row) return null;
    const data = row.data, expired = ['awaiting', 'exchanging'].includes(data.status) && data.until <= clock();
    return { connectionId: row.id, provider: data.provider, status: expired ? 'expired' : data.status, retryable: data.retryable === true, message: expired ? '这次连接已过期，可以重新连接。' : data.message || ({ completed: '日历已连接，请选择默认写入的日历。', processing: '我正在读取日历目录，请稍等。', exchanging: '我正在核对飞书授权。', awaiting: '请完成日历授权。' })[data.status] || '连接还需要核对。', ...(data.accountId ? { accountId: data.accountId } : {}) };
  }
  return { begin, exchanging, stage, finish, failed, latest };
}
