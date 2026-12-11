// 微信明确的账户指令绕开日程模型；已处理报文保留回执，重放不会恢复旧设置。
import { createHash } from 'node:crypto';
import { wechatTeamCommand, executeWechatTeam } from './wechat-team.mjs';

const COMMANDS = new Map([
  ['/navi status', 'status'], ['查看Navi接入状态', 'status'],
  ['/navi pause', 'pause'], ['暂停Navi', 'pause'],
  ['/navi resume', 'resume'], ['恢复Navi', 'resume'],
  ['通知设置', 'calendar'], ['早晚报设置', 'calendar'], ['日历设置', 'calendar'], ['连接日历', 'calendar'], ['/navi calendar', 'calendar'],
  ['个人资料','personal'],['/navi data','personal'],
  ['/navi usage', 'usage'], ['查看Navi用量', 'usage'],
]);

// 只认固定账户命令，日程里出现“暂停”和“恢复”仍交给原业务理解。
export function accountCommand(text) { return typeof text === 'string' ? COMMANDS.get(text.trim()) : undefined; }

// 宿主先验签并解析个人范围，再调用本入口，客户端不能提交可信身份。
export function createWechatControls({ repository, onboarding, usage, portal, identity, secretStore }) {
  // 明确展示尚未接通的步骤，不把保存账户当作上游授权健康。
  async function execute(scope, command, context) {
    if (typeof command === 'object') return executeWechatTeam({ identity, secretStore, scope, context, command });
    if(command==='personal'){if(!portal)return '个人资料页面暂未开放，请稍后再试。';const link=await portal.issueLink(scope,context);return '点这里导出资料或关闭当前工作区：\n'+link.url+'\n链接5分钟内有效，打开后会失效。';}
    if (command === 'calendar') { if (!portal) return '日历设置页面暂未开放，请稍后再试。'; const link = await portal.issueLink(scope, context); return `点这里连接日历或查看同步设置：\n${link.url}\n链接5分钟内有效，打开后会失效。`; }
    if (command === 'paused_input') return 'Navi 已暂停，我先不处理这条安排。你发“恢复Navi”就能继续。';
    if (command === 'pause') { await onboarding.pause(scope, context); return '我先暂停 Navi 的日程处理和主动提醒。你发“恢复Navi”就能继续。'; }
    if (command === 'resume') { await onboarding.resume(scope, context); return 'Navi 已恢复，我会继续处理日程和提醒。'; }
    if (command === 'usage') {
      if (!usage) return '目前还没有启用个人用量统计。';
      const summary = await usage.summary(scope);
      return `本${summary.period === 'day' ? '日' : '月'}已调用模型 ${summary.usedCalls} 次，已知用量 ${summary.usedTokens} token。${summary.unknownUsageCalls ? `另有 ${summary.unknownUsageCalls} 次还没有取得实际用量。` : ''}`;
    }
    const value = await onboarding.status(scope, context), names = { wechatBound: '微信绑定', calendarConnected: '日历连接', defaultCalendarSelected: '默认写入日历', modelAssigned: '日程服务开通', accountActive: '恢复 Navi' };
    const missing = Object.entries(value.checks).filter(([, passed]) => !passed).map(([key]) => names[key]);
    return missing.length ? `还需要完成：${missing.join('、')}。` : `微信和日历已经连接，默认写入“${value.defaultCalendar.name}”。`;
  }
  // 状态变化前保存操作身份，进程中断时不盲目重放账户指令。
  async function handle(principal, envelope) {
    let command = accountCommand(envelope.text) || wechatTeamCommand(envelope.text);
    if (!command) { try { await onboarding.assertActive(principal.scope, { authorization: principal.authorization }); return undefined; } catch (error) { if (error.code !== 'ACCOUNT_PAUSED') throw error; command = 'paused_input'; } }
    const scope = principal.scope, id = createHash('sha256').update(JSON.stringify([envelope.conversationId || 'default', envelope.messageId])).digest('hex'), fingerprint = createHash('sha256').update(envelope.text).digest('hex');
    const prior = await repository.transaction(scope, async tx => {
      const row = await tx.get('product_control_receipts', id);
      if (row) { if (row.data.fingerprint !== fingerprint) throw Object.assign(Error('同一报文不能换成其他内容'), { code: 'CONTROL_MESSAGE_CONFLICT' }); return row.data; }
      await tx.put('product_control_receipts', id, { fingerprint, state: 'processing', command }, { expectedRevision: 0 });
      return undefined;
    });
    if (prior) return await storedResult(scope, id, prior) || { ok: false, status: 'uncertain', reply: '这条账户指令还需要核对，我没有重复执行。' };
    const value = await execute(scope, command, { authorization: principal.authorization }), reply = typeof value === 'string' ? value : value.reply, result = { ok: value?.ok !== false, status: 'complete', reply, conversationId: envelope.conversationId || 'default', messageId: envelope.messageId };
    if (value?.private) await secretStore.set(scope, 'wechat-control-receipt:' + id, result);
    await repository.transaction(scope, async tx => { const row = await tx.get('product_control_receipts', id); await tx.put('product_control_receipts', id, { ...row.data, state: 'complete', ...(value?.private ? { privateResult: true } : { result }) }, { expectedRevision: row.revision }); });
    return result;
  }
  // 含邀请凭据的回执只能从个人密文槽读取，普通业务记录只保存定位标记。
  async function storedResult(scope, id, data) { return data?.privateResult ? await secretStore?.get(scope, 'wechat-control-receipt:' + id) : data?.result; }
  // 轮询复用同一份账户回执，普通日程报文继续由core查询。
  async function result(scope, envelope) {
    const id = createHash('sha256').update(JSON.stringify([envelope.conversationId || 'default', envelope.messageId])).digest('hex');
    const row = await repository.read(scope, 'product_control_receipts', id); return storedResult(scope, id, row?.data);
  }
  return { handle, result };
}
