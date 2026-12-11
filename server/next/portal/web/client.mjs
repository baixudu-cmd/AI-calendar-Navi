// 门户凭据只在内存与HttpOnly会话中使用，初始短期票据在发请求前退出地址栏。

export class PortalError extends Error {
  // 公开错误只保留安全文案与会话分类，不附带网络请求正文。
  constructor(message, code = 'REQUEST_FAILED', status = 0) { super(message); this.code = code; this.status = status; }
}

// 地址片段中的ticket只兑换一次，返回链接也不会继续保留它。
export function consumeTicket(location, history) {
  const ticket = new URLSearchParams(location.hash?.slice(1) || '').get('ticket');
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  return ticket || undefined;
}

// 客户端不接受调用方自报个人scope，身份始终来自同源cookie。
export function createPortalClient({ fetch: request = globalThis.fetch.bind(globalThis), location = globalThis.location, history = globalThis.history, timeoutMs = 90000 } = {}) {
  let csrfToken = null, sessionEpoch = 0;
  // 旧请求只报告会话已切换，不交付旧数据，也不改变当前会话凭据。
  function assertCurrent(epoch) { if (epoch !== sessionEpoch) throw new PortalError('设置会话已经切换。', 'SESSION_CHANGED'); }
  // 退出或过期只撤回发起请求的那一代，同时废弃该代其他在途结果。
  function clearSession(epoch) { if (epoch === sessionEpoch) { csrfToken = null; sessionEpoch++; } }
  // 接口响应只接受JSON和明确成功状态，错误文案不会携带原始响应正文。
  async function post(url, payload, csrf = false, epoch = sessionEpoch) {
    assertCurrent(epoch);
    const token = csrfToken;
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await request(url, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal, headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-Navi-CSRF': token } : {}) }, body: JSON.stringify(payload) });
      assertCurrent(epoch);
      let value; try { value = await response.json(); } catch { throw new PortalError('暂时没有读到结果，请稍后重试。'); }
      assertCurrent(epoch);
      if (!response.ok || value?.ok !== true) {
        if (response.status === 401) throw new PortalError('这个设置链接已过期，请回微信发“日历设置”重新打开。', 'SESSION_EXPIRED', 401);
        const message = typeof value?.reply === 'string' ? value.reply : typeof value?.message === 'string' ? value.message : '这次没有完成，请稍后再试。';
        throw new PortalError(message.slice(0, 500), typeof value?.code === 'string' ? value.code : 'REQUEST_FAILED', response.status);
      }
      return value;
    } catch (error) {
      assertCurrent(epoch);
      if (error instanceof PortalError) { if (error.code === 'SESSION_EXPIRED') clearSession(epoch); throw error; }
      throw new PortalError(controller.signal.aborted ? '连接有点久，我还没拿到结果。请先刷新状态，避免重复连接。' : '暂时连不上 Navi，请检查网络后重试。', controller.signal.aborted ? 'REQUEST_UNCERTAIN' : 'NETWORK_FAILED');
    } finally { clearTimeout(timer); }
  }
  // 同一页面刷新时恢复cookie会话；初次进入先消费短期链接。
  async function open() {
    const epoch = ++sessionEpoch; csrfToken = null;
    const ticket = consumeTicket(location, history), result = await post('/connect/session', ticket ? { ticket } : {}, false, epoch);
    assertCurrent(epoch);
    if (typeof result.csrfToken !== 'string' || !result.csrfToken || result.csrfToken.length > 1024) { clearSession(epoch); throw new PortalError('没有取得有效设置会话，请回微信重新打开。', 'SESSION_EXPIRED', 401); }
    csrfToken = result.csrfToken; return result.view || {};
  }
  // 只有已兑换的会话可以提交设置，页面不会把票据或密码拼到URL。
  async function action(action, input = {}) {
    const epoch = sessionEpoch;
    if (!csrfToken) throw new PortalError('请回微信发“日历设置”重新打开。', 'SESSION_EXPIRED', 401);
    try { const result = await post('/connect/api', { action, input }, true, epoch); assertCurrent(epoch); return result; }
    finally { if (action === 'logout') clearSession(epoch); }
  }
  return { open, action,checkReceipt:input=>post('/connect/close-status',input) };
}
