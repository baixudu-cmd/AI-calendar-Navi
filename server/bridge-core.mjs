// 桌面桥接协议：只允许连接检查、只读快照和现有 Navi 对话入口；依赖由线上组装层提供。
import { randomUUID } from 'node:crypto';

const MAX_TEXT_BYTES = 48 * 1024;

// 校验固定协议，禁止客户端选择文件、命令或服务器凭据。
export function validateRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求格式无效');
  if (!['health', 'workspace', 'chat', 'todo', 'plan', 'plan_edit', 'plan_commit'].includes(value.action)) throw new Error('不支持此桌面操作');
  const request = { action: value.action };
  if (value.action === 'plan') { request.input = value.input; }
  if (value.action === 'plan_edit') { request.input = value.input; }
  if (value.action === 'plan_commit') {
    if (value.confirmed !== true || typeof value.token !== 'string' || value.token.length > 48 * 1024) throw new Error('请核对有效方案后确认');
    request.confirmed = true; request.token = value.token;
  }
  if (value.action === 'todo') {
    if (!['complete', 'shelve', 'restore'].includes(value.operation) || typeof value.seedId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value.seedId)) throw new Error('待办操作无效');
    request.operation = value.operation;
    request.seedId = value.seedId;
  }
  if (value.action === 'workspace') {
    if (!validDate(value.startDate) || !validDate(value.endDate)) throw new Error('请选择有效日期');
    const days = (Date.parse(value.endDate) - Date.parse(value.startDate)) / 86400000;
    if (days < 0 || days > 93) throw new Error('每次最多同步 93 天的日程');
    request.startDate = value.startDate;
    request.endDate = value.endDate;
  }
  if (value.action === 'chat') {
    if (typeof value.text !== 'string' || !value.text.trim() || Buffer.byteLength(value.text) > MAX_TEXT_BYTES) throw new Error('消息为空或超过长度限制');
    if (typeof value.messageId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(value.messageId)) throw new Error('消息标识无效');
    request.text = value.text;
    request.messageId = value.messageId;
  }
  return request;
}

// 仅接受真实存在的日历日期。
function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

// 将已验证请求交给现有能力；聊天不自动重试，避免不明确结果导致重复写入。
export async function handleDesktopRequest(input, dependencies) {
  const request = validateRequest(input);
  if (request.action === 'plan') return dependencies.planner.generate(request.input);
  if (request.action === 'plan_edit') return dependencies.planner.edit(request.input);
  if (request.action === 'plan_commit') return dependencies.planner.commit(request);
  if (request.action === 'health') return { ok: true, protocol: 1, service: 'Navi', chatAvailable: await dependencies.health() };
  if (request.action === 'todo') return dependencies.todo(request);
  if (request.action === 'workspace') {
    const result = await dependencies.workspace(request);
    return { ok: true, protocol: 1, ...result, syncedAt: new Date().toISOString() };
  }
  const result = await dependencies.chat({ text: request.text, messageId: request.messageId, requestId: `desktop_${randomUUID()}` });
  if (!result || typeof result.reply !== 'string' || typeof result.ok !== 'boolean') throw new Error('Navi 返回了无法识别的结果');
  return { ok: result.ok, reply: result.reply, actionType: result.actionType || '', calendarChanged: result.calendarChanged === true };
}

// 限制 SSH 标准输入的大小和等待时间，不等待无限输入。
export async function readRequest(stream, { maxBytes = 64 * 1024, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => finish(new Error('接收请求超时')), timeoutMs);
    // 所有出口都取消监听，防止结束后继续保存输入。
    function finish(error) {
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      if (error) { stream.pause(); reject(error); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('请求不是有效 JSON')); }
    }
    // 超过上限立即拒绝，不再积累内容。
    function onData(chunk) { size += Buffer.byteLength(chunk); if (size > maxBytes) finish(new Error('请求超过长度限制')); else chunks.push(Buffer.from(chunk)); }
    // 完成输入后解析一次请求。
    function onEnd() { finish(); }
    // 读取失败统一结束本次请求。
    function onError() { finish(new Error('无法读取请求')); }
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}
