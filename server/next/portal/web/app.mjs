// 页面把本人操作交给同源门户接口，密码提交后清空，账户状态始终从服务器重新读取。
import { createPortalClient, PortalError } from './client.mjs';
import { defaultRange, trustedAuthorizationUrl, issuedHostedSecret, forgetHostedSecret, syncPreviewInput, notificationInput } from './model.mjs';
import {createPersonalDataController} from './personal-data.mjs';
import { renderPortal } from './view.mjs';

const app = document.getElementById('app'), client = createPortalClient();
const state = { view: {}, busy: false, appleOpen: false, appleEmail: '', personalFeishuOpen: false, personalFeishuAppId: '', disconnectId: null, conflictChoice: null, form: defaultRange(), notice: '', noticeKind: '', connectionDismissed: false, hostedForm: null, hostedSecret: null, hostedRevokeId: null, hostedCopied: null, notificationForm:null };
let pageEpoch = 0, pageActive = true;

// 离页、缓存恢复或重新打开后，旧异步结果不能再改当前页面。
function currentPage(epoch) { return pageActive && epoch === pageEpoch; }
// 会话已切换属于取消，页面不显示旧请求的成功或失败。
function cancelled(error, epoch) { return !currentPage(epoch) || error?.code === 'SESSION_CHANGED'; }
// 只有发起任务的页面仍有效时，才解除按钮等待并渲染。
function finishTask(epoch) { if (currentPage(epoch)) { busy(false); render(); } }

// 下载只使用同源返回的资料包，短期凭据不会进入链接或本地存储。
async function downloadPersonalData(result){
  const epoch=pageEpoch;
  if(!currentPage(epoch))throw new PortalError('设置页面已经切换。','SESSION_CHANGED');
  if(typeof result.content!=='string'||!/^navi-personal-[a-f0-9-]{36}\.json$/.test(result.filename)||!(/^[a-f0-9]{64}$/).test(result.sha256))throw new Error('个人资料包需要重新核对。');
  const bytes=new TextEncoder().encode(result.content),digest=await crypto.subtle.digest('SHA-256',bytes);
  if(!currentPage(epoch))throw new PortalError('设置页面已经切换。','SESSION_CHANGED');
  if([...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('')!==result.sha256)throw new Error('个人资料包需要重新核对。');
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/json;charset=utf-8'})),link=document.createElement('a');link.href=url;link.download=result.filename;document.body.append(link);try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),0);}
}
const personalController=createPersonalDataController({checkReceipt:input=>client.checkReceipt(input),request:(...args)=>client.action(...args),download:downloadPersonalData,onUpdate:patch=>Object.assign(state,patch)});
// 敏感操作不走自动刷新，也不在未知结果后重发。
async function personalTask(call,message=''){
 if(state.busy||!pageActive)return;const epoch=pageEpoch;busy(true);state.notice='';
 try{const result=await call();if(!currentPage(epoch)||result?.cancelled)return;Object.assign(state,personalController.state());if(result?.status==='closed_retained'){clearHostedSecret();state.view={};state.ended=true;}else if(message){state.notice=message;state.noticeKind='success';}}
 catch(error){if(cancelled(error,epoch))return;if(error.code==='PERSONAL_CLOSE_UNCERTAIN'){Object.assign(state,personalController.state());state.view={};state.notice=error.message;state.noticeKind='error';}else failed(error,epoch);}finally{finishTask(epoch);}
}

// 提交时只变更控件状态，输入框保留在原处，防止双击重复提交。
function busy(value) {
  state.busy = value; app.setAttribute('aria-busy', value ? 'true' : 'false');
  for (const control of app.querySelectorAll('button,input,select,textarea')) {
    if (value) { control.dataset.wasDisabled = control.disabled ? 'true' : 'false'; control.disabled = true; if (control.dataset.pending) { control.dataset.restingLabel = control.textContent; control.textContent = control.dataset.pending; } }
    else { control.disabled = control.dataset.wasDisabled === 'true'; if (control.dataset.restingLabel) { control.textContent = control.dataset.restingLabel; delete control.dataset.restingLabel; } delete control.dataset.wasDisabled; }
  }
}

// 渲染不复制敏感输入到状态，自动刷新也不会在用户填写表单时替换页面。
function render() { renderPortal(app, state, handlers); if(state.busy)busy(true); }

// 一次性秘密在关闭、离页或失去会话时退出内存与DOM，不影响用户主动复制的剪贴板。
function clearHostedSecret() {
  for (const input of app.querySelectorAll('[data-hosted-secret]')) input.value = '';
  forgetHostedSecret(state.hostedSecret); state.hostedSecret = null; state.hostedCopied = null;
}

// 新页面或退出后不沿用上一会话的个人草稿、账户选择和一次性秘密。
function clearSessionInputs() {
  personalController.clear();clearHostedSecret();state.notificationForm=null;state.appleOpen=false;state.appleEmail='';state.personalFeishuOpen=false;state.personalFeishuAppId='';
  state.disconnectId=null;state.conflictChoice=null;state.hostedForm=null;state.hostedRevokeId=null;
  state.view={};state.notice='';state.noticeKind='';
}

// 会话失效时移除本人账户内容；普通失败保留可重试状态。
function failed(error, epoch = pageEpoch) {
  if (cancelled(error, epoch)) return;
  if (error?.code === 'SESSION_EXPIRED') { personalController.clear();clearHostedSecret(); state.notificationForm=null; state.sessionError = error.message; state.view = {}; state.appleOpen = false; state.personalFeishuOpen = false; state.personalFeishuAppId = ''; }
  else { state.notice = error instanceof PortalError ? error.message : '这次没有完成，请刷新状态后再试。'; state.noticeKind = 'error'; }
}

// 所有变更共用一次在途请求，未知结果不自动重发。
async function perform(action, input = {}, message = '', { quiet = false } = {}) {
  if (state.busy || !pageActive) return null;
  const epoch = pageEpoch;
  busy(true); if (!quiet) { state.notice = ''; state.noticeKind = ''; }
  try {
    const previousConnection = JSON.stringify(state.view.connection || null);
    const result = await client.action(action, input);
    if (!currentPage(epoch) || result?.cancelled) return null;
    const nextView = result.view || (await client.action('view')).view || {};
    if (!currentPage(epoch)) return null;
    state.view = nextView;
    state.connectionDismissed = previousConnection === JSON.stringify(state.view.connection || null);
    state.disconnectId = null; state.conflictChoice = null;
    if (action === 'hosted_revoke') { if (state.hostedSecret?.credentialId === input.credentialId) clearHostedSecret(); state.hostedRevokeId = null; }
    if (message && !(action === 'connect_icloud' && !['completed', 'success'].includes(state.view.connection?.status) && state.view.connection?.status) && !(action === 'hosted_ensure' && state.view.hosted?.connected === false)) { state.notice = message; state.noticeKind = 'success'; }
    return result;
  } catch (error) { if (!cancelled(error, epoch) && (!quiet || error?.code === 'SESSION_EXPIRED')) failed(error, epoch); return null; }
  finally { finishTask(epoch); }
}

// 初始票据兑换和已存在会话恢复走相同入口，不接受地址栏的成功标记作为事实。
async function reopen() {
  if (state.busy || !pageActive) return;
  const epoch = ++pageEpoch;
  clearSessionInputs();
  busy(true); state.sessionError = ''; state.ended = false;
  render();
  startRefresh();
  try { const view = await client.open(); if (!currentPage(epoch)) return; state.view = view; state.notice = ''; state.connectionDismissed = false; }
  catch (error) { if (cancelled(error, epoch)) return; state.sessionError = error instanceof PortalError ? error.message : '请回微信发“日历设置”，再打开新的链接。'; state.view = {}; }
  finally { finishTask(epoch); }
}

// 苹果字段只在当前提交中使用，密码在发出请求前退出表单。
async function connectApple(form) {
  if (state.busy || !pageActive || !form.reportValidity()) return;
  const epoch = pageEpoch;
  const email = form.elements.email.value.trim(), passwordInput = form.elements.appPassword, appPassword = passwordInput.value.trim();
  passwordInput.value = ''; state.appleEmail = email;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const result = await perform('connect_icloud', { email, appPassword, name: '苹果日历', timezone }, '苹果日历已连接。请选择新安排的默认写入位置。');
  if (currentPage(epoch) && result && !['failed','uncertain','pending','claimed'].includes(state.view.connection?.status)) { state.appleOpen = false; render(); }
}

// 飞书跳转只采用服务器返回的官方授权地址，页面不接收授权码或令牌。
async function connectFeishu(action = 'connect_feishu', input = {}) {
  if (state.busy || !pageActive) return;
  const epoch = pageEpoch; let navigating = false;
  busy(true); state.notice = '';
  try {
    const result = await client.action(action, input);
    if (!currentPage(epoch)) return;
    const url = trustedAuthorizationUrl(result.authorizeUrl);
    if (!url) throw new PortalError('飞书授权入口暂时不可用，请稍后重试。');
    location.assign(url); navigating = true;
  } catch (error) { failed(error, epoch); }
  finally { if (!navigating) finishTask(epoch); }
}

// 个人飞书密钥只用于本次同源提交，发出请求前清空输入框。
async function connectPersonalFeishu(form) {
  if (state.busy || !pageActive || !form.reportValidity()) return;
  const appId = form.elements.appId.value.trim();
  const secretInput = form.elements.appSecret;
  const appSecret = secretInput.value.trim();
  secretInput.value = '';
  state.personalFeishuAppId = appId;
  await connectFeishu('connect_feishu_personal', { appId, appSecret });
}

// 预览使用用户明确选择的日历编号和日期，当前步骤不会提交复制确认。
async function preview(form) {
  if (!pageActive || !form.reportValidity() || state.busy) return;
  const input = syncPreviewInput(form,state.view);
  if (input.range && input.range.endDate < input.range.startDate) { state.notice = '结束日期需要晚于或等于开始日期。'; state.noticeKind = 'error'; render(); return; }
  await perform('sync_preview', input);
}

// 退出只结束网页设置会话，不把本人账户切换成停用。
async function logout() {
  if (state.busy || !pageActive) return;
  const epoch = pageEpoch; let error, skipped = false;
  clearSessionInputs(); state.notice=''; busy(true);
  try { await client.action('logout'); }
  catch (failure) { if (cancelled(failure, epoch)) skipped = true; else error = failure; }
  finally {
    if (currentPage(epoch) && !skipped) {
      clearSessionInputs(); state.view = {}; state.notice = '';
      state.ended = !error || error.code === 'SESSION_EXPIRED';
      state.sessionError = state.ended ? '' : '本页资料已清空，但服务器退出还没有确认。请重新打开设置核对。';
    }
    finishTask(epoch);
  }
}

// 设备密码与订阅链接先留住本次返回值，再刷新元数据，避免二次读取丢掉一次性结果。
async function createHosted(kind, form) {
  if (state.busy || !pageActive || !form.reportValidity()) return;
  const epoch = pageEpoch;
  clearHostedSecret(); busy(true); state.notice = '';
  try {
    const action = kind === 'device' ? 'hosted_device_create' : 'hosted_feed_create', result = await client.action(action, { label: form.elements.label.value.trim() });
    if (!currentPage(epoch)) return;
    const secret = issuedHostedSecret(action, result);
    if (!secret) throw new PortalError('连接信息没有完整返回。请刷新状态后停用这条连接，再重新生成。');
    state.hostedSecret = secret; state.hostedForm = null; state.hostedRevokeId = null;
    if (result.view) state.view = result.view;
    else try { const refreshed = await client.action('view'); if (!currentPage(epoch)) return; state.view = refreshed.view || state.view; } catch (error) { if (cancelled(error, epoch)) return; if (error?.code === 'SESSION_EXPIRED') throw error; state.notice = '连接信息已生成，请先保存。账户列表暂时没有刷新。'; state.noticeKind = 'warning'; }
  } catch (error) { failed(error, epoch); }
  finally { finishTask(epoch); }
}

// 复制只能读取当前仍显示的一次性结果，失败时留在原处供用户手动复制。
async function copyHosted(key) {
  if (!pageActive || !['username', 'password', 'serverUrl', 'calendarUrl', 'url'].includes(key) || !state.hostedSecret || typeof state.hostedSecret[key] !== 'string') return;
  const epoch = pageEpoch;
  const secret = state.hostedSecret;
  try { if (!navigator.clipboard?.writeText) throw Error(); await navigator.clipboard.writeText(secret[key]); if (!currentPage(epoch) || state.hostedSecret !== secret) return; state.hostedCopied = key; render(); }
  catch { if (!currentPage(epoch) || state.hostedSecret !== secret) return; const input = document.getElementById('hosted-secret-' + key), feedback = document.getElementById('hosted-copy-feedback'); if (feedback) feedback.textContent = '请长按上面的内容复制。'; input?.focus(); input?.select(); }
}

// 保存后采用服务器重新读到的结果，失败时保留用户正在编辑的选择。
async function updateNotifications(form){if(state.busy||!pageActive||!form.reportValidity())return;const epoch=pageEpoch,result=await perform('notifications_update',notificationInput(form),'通知设置已保存。');if(currentPage(epoch)&&result){state.notificationForm=null;render();}}

const handlers = {
 exportPersonalData:()=>personalTask(()=>personalController.exportPersonalData(),'资料包已生成，浏览器会开始下载。'),
 previewPersonalClose:()=>personalTask(()=>personalController.previewPersonalClose()),
 checkPersonalClose:()=>personalTask(()=>personalController.checkPersonalClose()),
 confirmPersonalClose:()=>personalTask(()=>personalController.confirmPersonalClose()),
 cancelPersonalClose:()=>{personalController.cancelPersonalClose();render();},
 setPersonalConfirmText:value=>{personalController.setPersonalConfirmText(value);const button=app.querySelector('[data-personal-close-confirm]');if(button)button.disabled=state.busy||!state.personalClosePreview?.canClose||value!==state.personalClosePreview?.confirmText;},
  perform, connectApple, connectFeishu, connectPersonalFeishu, preview, logout, reopen, createHosted, copyHosted, updateNotifications,
  // 用户编辑通知时保留草稿，自动刷新不会替换尚未保存的选择。
  changeNotifications(key,value){state.notificationForm||={...state.view.notifications};state.notificationForm[key]=value;},
  // 密码显示期间先保存或关闭结果，再生成下一份连接信息。
  showHostedForm(kind) { if (state.busy || state.hostedSecret) return; state.hostedForm = kind; state.hostedRevokeId = null; render(); if (kind) document.getElementById('hosted-connection-label')?.focus(); },
  // 关闭结果清空一次性值，普通状态刷新不会再次显示它们。
  closeHostedSecret() { clearHostedSecret(); render(); },
  // 停用只作用于用户选择的一台设备或一个订阅。
  askHostedRevoke(credentialId) { state.hostedRevokeId = credentialId; render(); },
  // 用户打开表单时只聚焦邮箱，不能让浏览器代入Apple主密码。
  toggleApple(value) { state.appleOpen = value; state.notice = ''; render(); if (value) document.getElementById('apple-email')?.focus(); },
  // 关闭表单即丢弃输入，重新打开时只聚焦公开的应用编号。
  togglePersonalFeishu(value) {
    state.personalFeishuOpen = value;
    state.notice = '';
    if (!value) state.personalFeishuAppId = '';
    render();
    if (value) document.getElementById('personal-feishu-app-id')?.focus();
  },
  // 页面内确认保留上下文，取消不会触发服务器操作。
  askDisconnect(accountId) { state.disconnectId = accountId; render(); },
  // 每次只保留一个冲突选择，真实提交仍带服务器修订号。
  askChoice(value) { state.conflictChoice = value; render(); },
  // 日期和目录草稿保存在当前页面内存，刷新状态时不改用户选择。
  changeForm(key, value) { state.form[key] = value; if(key==='rangeMode')render(); if (key === 'startDate') { const end = app.querySelector('[name=endDate]'); if (end) end.min = value; } },
  // 手动刷新读取状态，不重发先前的连接或同步写入。
  refresh: () => perform('view'),
};

let refreshTimer;
// 仅在活动同步、页面可见且用户未编辑时更新状态，后台不持续请求。
function startRefresh() {
  clearInterval(refreshTimer);
  const epoch=pageEpoch;
  refreshTimer = setInterval(() => {
    if (!currentPage(epoch) || document.visibilityState !== 'visible' || state.busy || state.sessionError || state.ended || state.appleOpen || state.personalFeishuOpen || state.disconnectId || state.conflictChoice || state.hostedForm || state.hostedSecret || state.hostedRevokeId || state.notificationForm || state.personalClosePreview || state.personalCloseReceipt || ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
    if ((state.view.sync?.pairs || []).some(pair => pair.state === 'active')) perform('view', {}, '', { quiet: true });
  }, 30000);
}
// 用户从官方授权页返回缓存页面时，重新核对会话并解除旧按钮的等待状态。
addEventListener('pageshow', event => {
  if (!event.persisted) return;
  pageEpoch++;pageActive=true;
  for (const input of app.querySelectorAll('input[type=password]')) input.value = '';
  busy(false); reopen();
});
addEventListener('pagehide', () => { pageEpoch++;pageActive=false;clearInterval(refreshTimer);clearSessionInputs();busy(false);render(); });
reopen();
