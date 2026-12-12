// 候选服务宿主装配身份、模型、日历和统一API；旧授权只允许通过受控依赖借用。
import { Pool } from 'pg';
import path from 'node:path';
import { createFileRepository, createPostgresRepository } from '../persistence/index.mjs';
import { createIdentityService } from '../identity/index.mjs';
import { createWechatVerifier } from '../channels/wechat.mjs';
import { createCalendarDirectory } from '../connectors/index.mjs';
import { loadLegacyCore } from '../core/legacy-loader.mjs';
import { createNaviCore } from '../core/service.mjs';
import { DEFAULT_WECHAT_DEBOUNCE_MS } from '../core/wechat-burst.mjs';
import { createHttpCompletion } from '../agent/http-completion.mjs';
import { createReminderWorker } from '../delivery/reminders.mjs';
import { createBriefingWorker } from '../delivery/briefings.mjs';
import { createApplication } from '../api/application.mjs';
import { createHttpServer } from '../api/http.mjs';
import { validateConfig, readHostFile, modelOptions, wechatSecretSource } from './config.mjs';
import { createScopedSecretStore, createPrivateCredentialDelivery } from './private-storage.mjs';
import { trackIdentity, createQueueWorker } from './queue.mjs';
import { createModelScopeRouter } from './model-scopes.mjs';
import { createObserver } from './observe.mjs';
import { runtimeRoles, workerGroup } from './roles.mjs';
import { calendarView } from './calendar-view.mjs';
import { createOnboardingService } from '../product/onboarding.mjs';
import { createAccountConnectionsService } from '../product/account-connections.mjs';
import { createWechatControls } from '../product/controls.mjs';
import {createSourceUsageService} from '../product/source-usage.mjs';
import {createSourceMeteredCompletion} from '../product/source-completion.mjs';
import {createPersonalDataService} from '../product/personal-data.mjs';
import {createPersonalReceiptService} from '../product/personal-receipt.mjs';
import {createPersonalActivityService} from '../product/personal-activity.mjs';
import {recoverPersonalClosures} from '../product/personal-recovery.mjs';
import {verifyHostedActivity} from '../hosted-calendar/activity.mjs';
import {createPersonalLifecycleService} from '../product/personal-lifecycle.mjs';
import {createPersonalIdentityLifecycle} from '../identity/personal-lifecycle.mjs';
import {assertPersonalOpenInTransaction} from '../product/personal-contracts.mjs';
import { createUsageService } from '../product/usage.mjs';
import { createMeteredCompletion } from '../product/usage-completion.mjs';
import { createOperationsService } from '../product/operations.mjs';
import { createUsageConfigSource } from './usage-config.mjs';
import { createUsageOwnerSource } from './usage-owner.mjs';
import { createMirrorReminderGuard } from '../sync/reminder-source.mjs';
import { createMirrorReminderReconciler } from '../sync/reminder-reconcile.mjs';
import { createCalendarSyncService } from '../sync/service.mjs';
import { createSyncSettingsService } from '../product/sync-settings.mjs';
import { createCalendarPortal } from '../portal/service.mjs';
import { createPortalRouter } from '../portal/http.mjs';
import { createFeishuOAuth } from '../portal/feishu-oauth.mjs';
import { createHostedAccess } from '../hosted-calendar/access.mjs';
import { createHostedDavRouter } from '../hosted-calendar/proxy.mjs';
import { createRadicaleBackend } from '../hosted-calendar/backend.mjs';
import { createHostedCalendarService } from '../hosted-calendar/service.mjs';
import { createNotificationSettings } from '../product/notification-settings.mjs';
import { createDirectReminderService } from '../sync/direct-reminders.mjs';
import { createHeartbeatWriter } from '../operations/health.mjs';
import { createNightlyMemoryDream } from './memory-dream.mjs';

// 外部日志只收到短错误分类，底层异常、聊天正文和凭据不经过日志回调。
function errorReporter(callback = () => {}) {
  return error => { const code = /^[A-Za-z_][A-Za-z_0-9]{0,79}$/.test(error?.code) ? error.code : 'RUNTIME_OPERATION_FAILED'; try { callback({ code }); } catch { /* 日志失败不改变已经提交的业务结果。 */ } };
}

// PostgreSQL连接单独读取私有文件，宿主不自动执行DDL或导入旧状态。
async function postgresPool(filename) {
  const value = JSON.parse(await readHostFile(filename, { privateFile: true }));
  const allowed = ['host', 'port', 'user', 'database', 'password', 'ssl', 'max'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw Object.assign(Error('数据库连接配置无效'), { code: 'INVALID_DATABASE_CONFIG' });
  for (const name of ['host', 'user', 'database', 'password']) if (typeof value[name] !== 'string' || !value[name] || value[name].length > 2048) throw Object.assign(Error('数据库连接配置无效'), { code: 'INVALID_DATABASE_CONFIG' });
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || value.max !== undefined && (!Number.isInteger(value.max) || value.max < 1 || value.max > 30)) throw Object.assign(Error('数据库连接配置无效'), { code: 'INVALID_DATABASE_CONFIG' });
  return new Pool({ ...value, max: value.max || 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 });
}

// 测试可以注入端口；真实宿主只从显式配置读取外部资源，不自动寻找个人生产授权。
export async function createRuntime(configuration, ports = {}) {
  const config = validateConfig(configuration), roles = runtimeRoles(config.role), onError = errorReporter(ports.onError);
  if (roles.notify && config.reminders?.enabled && typeof ports.sendReminder !== 'function') throw Object.assign(Error('提醒发送通道尚未注入'), { code: 'REMINDER_CHANNEL_UNAVAILABLE' });
  if (roles.notify && config.briefings?.enabled && typeof ports.sendReminder !== 'function') throw Object.assign(Error('早晚报发送通道尚未注入'), { code: 'BRIEFING_CHANNEL_UNAVAILABLE' });
  let ownedPool;
  try {
    let repository = ports.repository;
    if (!repository) {
      if (config.repository.type === 'file') repository = createFileRepository({ directory: config.repository.directory });
      else { ownedPool = await postgresPool(config.repository.configFile); ownedPool.on('error', onError); repository = createPostgresRepository({ pool: ownedPool }); }
    }
    const secretStore = ports.secretStore || await createScopedSecretStore(config.secretsDirectory);
    const now = ports.now || Date.now;
    const onCredentialIssued = ports.onCredentialIssued || (config.credentialDelivery ? createPrivateCredentialDelivery(config.credentialDelivery.directory) : undefined);
    const identity = trackIdentity(createIdentityService({ repository, now, onCredentialIssued, verifyWechatEnvelope: createWechatVerifier({ secrets: ports.wechatSecretSource || wechatSecretSource(config.wechat), clock: now, maxAgeMs: config.wechat?.maxAgeMs }) }), repository);
    // 没有私有投递路径时明确阻止签发，避免让用户等待一封不存在的验证邮件。
    if (!onCredentialIssued) for (const name of ['register', 'requestVerification', 'requestRecovery']) identity[name] = async () => { throw Object.assign(Error('账户验证投递尚未接通'), { code: 'channel_unavailable' }); };
    const directory = ports.calendars || createCalendarDirectory({ repository, secretStore, legacyCalendarFactory: ports.legacyCalendarFactory, borrowFeishuAccessToken: ports.borrowFeishuAccessToken, connectorFactory: ports.connectorFactory, connectorOptions: ports.connectorOptions });
    const usageSource = config.product?.usageFile ? createUsageConfigSource(config.product.usageFile) : undefined;
    const ownerSource = ports.usageOwnerSource || (process.platform === 'linux' ? createUsageOwnerSource() : undefined);
    let sourceUsage;
    const sourceUsageFor=()=>sourceUsage||=createSourceUsageService({repository,ownerSource,clock:now,policyForSource:usageSource.policyForSource,priceFor:usageSource.priceFor});
    const usage = ports.usage || (usageSource ? createUsageService({ repository, clock: now, policyFor: usageSource.policyFor, priceFor: usageSource.priceFor, ownerSource }) : undefined);
    const operations = config.product ? createOperationsService({ repository, clock: now }) : undefined;
    const observe = createObserver({ operations, now, onError });
    let completionFor = ports.completionFor, onboarding;
    const authorize = async (scope, context = {}) => { await identity.assertStoredScope(scope, context); return true; };
    if (config.product) onboarding = createOnboardingService({ repository, calendars: directory, now, authorize, modelAccess: async scope => { try { if (!completionFor) return { assigned: false }; await completionFor(scope); return { assigned: true }; } catch { return { assigned: false }; } }, readWechatBindings: async (scope, context) => (await identity.listWechatBindingsForScope(scope, context)).items, unbindWechat: (scope, input, context) => identity.unbindWechatForScope(scope, input, context), deliverConnection: ports.deliverCalendarConnection });
    const assertActive = async scope => { await authorize(scope); await onboarding?.assertActive(scope); };
    const isActive = async scope => { try { await repository.transaction(scope,assertPersonalOpenInTransaction);if(onboarding)await assertActive(scope);return true;}catch(error){if(['ACCOUNT_PAUSED','WORKSPACE_CLOSED'].includes(error.code))return false;throw error;} };
    const guardedCalendars = calendarView(directory, { assertActive });
    const sync = config.sync?.enabled || config.portal?.enabled ? createCalendarSyncService({ repository, calendarDirectory: guardedCalendars, clock: now, maxWrites: config.sync?.maxWrites }) : undefined;
    const calendars = sync ? calendarView(guardedCalendars, { assertActive, sync }) : guardedCalendars;
    const checkMirrorSource = sync ? createMirrorReminderGuard({ sync, calendarDirectory: guardedCalendars, repository }) : undefined;
    let hostedBackend;
    const product = onboarding ? { onboarding, usage, operations, connections: createAccountConnectionsService({ calendars, authorize }) } : undefined;
    if(product){const policy=config.product.personalData||{};product.personalReceipt=createPersonalReceiptService({repository,secretStore,clock:now});product.personalActivity=createPersonalActivityService({repository,clock:now,ownerSource,verifyReadOnly:input=>verifyHostedActivity(hostedBackend,input)});product.personalData=createPersonalDataService({repository,authorize,clock:now,...policy});product.personalLifecycle=createPersonalLifecycleService({repository,authorize,identityLifecycle:createPersonalIdentityLifecycle({repository,clock:now}),clock:now,recoveryOwnerSource:ownerSource,receipt:product.personalReceipt,...policy});const preview=product.personalLifecycle.previewClose;product.personalLifecycle.previewClose=async(scope,input,context)=>{await authorize(scope,context);await usage?.recoverInterrupted?.(scope);await product.personalActivity.reconcilePending(scope);return preview(scope,input,context);};}
    if(product) product.notifications = createNotificationSettings({ repository, identity, calendars, authorize, assertActive: (scope,context) => onboarding.assertActive(scope,context), clock:now });
    let portal, portalRouter, hosted, hostedDav;
    if (product && config.portal?.enabled && roles.serve) {
      product.syncSettings = createSyncSettingsService({ repository, calendars, sync, authorize, assertActive: (scope, context) => onboarding.assertActive(scope, context), clock: now, allowEnable: config.sync?.enabled === true && config.portal.allowSyncEnable === true });
      const feishu = ports.feishuOAuth || (config.portal.feishuRedirectVerified === true && config.portal.feishuConfigFile ? createFeishuOAuth(JSON.parse(await readHostFile(config.portal.feishuConfigFile, { privateFile: true }))) : undefined);
      if(config.hostedCalendar?.enabled) {
        const access = createHostedAccess({ repository, authorize, clock: now });
        const backend = hostedBackend = createRadicaleBackend({ url: config.hostedCalendar.backendUrl, publicUrl: config.portal.publicUrl });
        hosted = createHostedCalendarService({ repository, secretStore, calendars, access, backend, authorize, publicUrl: config.portal.publicUrl, development: config.portal.development, timezone: config.portal.timezone, clock: now });
        hostedDav = createHostedDavRouter({ access, backend, activity:product.personalActivity, publicUrl: config.portal.publicUrl, development: config.portal.development, onError });
      }
      portal = createCalendarPortal({ repository, secretStore, authorize, onboarding, connections: product.connections, calendars, syncSettings: product.syncSettings, notifications:product.notifications, personalData:product.personalData, personalLifecycle:product.personalLifecycle, personalReceipt:product.personalReceipt, usage, feishu, hosted, observe, clock: now, ...config.portal });
      portalRouter = createPortalRouter({ portal, development: config.portal.development, onError });
    }
    if (product) product.controls = createWechatControls({ repository, onboarding, usage, portal, identity, secretStore, notifications:product.notifications });
    let core = ports.core, modules = ports.modules;
    if (!core && (roles.serve || roles.chat)) {
      modules ||= await loadLegacyCore(config.legacyDirectory);
      let loadedCompletion;
      // API角色只入队；只有实际模型调用才读取模型凭据。
      const complete = ports.complete || (async (...args) => { loadedCompletion ||= modelOptions(config.model).then(createHttpCompletion).catch(error => { loadedCompletion = undefined; throw error; }); return (await loadedCompletion)(...args); });
      // 独立来源只从宿主配置选择，未分配来源不能回退消耗原账户。
      const sourceCompletions = new Map();
      const completeForSource = ports.completeForSource || (async sourceId => {
        const source = config.model.sources?.find(item => item.id === sourceId);
        if (!source) throw Object.assign(Error('此用户尚未分配模型账户'), { code: 'MODEL_ACCOUNT_REQUIRED' });
        if (!sourceCompletions.has(sourceId)) sourceCompletions.set(sourceId, modelOptions(source).then(createHttpCompletion).catch(error => { sourceCompletions.delete(sourceId); throw error; }));
        return sourceCompletions.get(sourceId);
      });
      completionFor ||= createModelScopeRouter({
        grantsFile: config.model.grantsFile, complete, sourceIds: (config.model.sources || []).map(item => item.id), completeForSource,
        // 托管网关统一走门面；独立接入的完成器自行声明工具协议，不从用户消息读取。
        requestOptionsForSource: sourceId => {
          const external = sourceId === undefined ? ports.complete : ports.completeForSource;
          const options = sourceId === undefined ? config.model.requestOptions
            : config.model.sources?.find(source => source.id === sourceId)?.requestOptions;
          return { ...options, toolProtocol: external ? external.modelRequest?.toolProtocol : 'facade' };
        },
      });
      // 授权端口先通过个人分配核验，之后才预留用量；统计失败不能丢失模型已有回复。
      const scopedCompletion = async scope => {
        const authorized = await completionFor(scope);
        const active = async (...args) => { await assertActive(scope); return observe(scope, 'model', () => authorized(...args)); };
        const modelPolicy = { decisionMode: authorized.decisionMode, modelRequest: authorized.modelRequest };
        if(!usage)return Object.assign(active,modelPolicy);
        const reserveTokens=payload=>usageSource?usageSource.reserveTokensFor(scope,payload):ports.reserveTokens(scope,payload);
        const prepare=typeof authorized.prepare==='function'?async()=>{const frozen=await authorized.prepare();return {...frozen,complete:async(...values)=>{await assertActive(scope);return observe(scope,'model',()=>frozen.complete(...values));}};}:undefined;
        const metered=createMeteredCompletion({service:usage,scope,complete:active,...(prepare?{prepare}:{}),clock:now,reserveTokens,onAccountingError:onError});
        // 来源策略在每次真正请求时核对；排队后的旧完成器不能绕过新启用的总限额。
        const dispatch=async(...args)=>{
          if(!usageSource||!await usageSource.hasSourcePolicies())return metered(...args);
          const combined=createSourceMeteredCompletion({service:usage,sourceService:sourceUsageFor(),scope,reserveTokens,clock:now,onAccountingError:onError,prepare:async()=>{
            if(typeof authorized.prepare!=='function')throw Object.assign(Error('模型来源尚未接通'),{code:'MODEL_SOURCE_UNAVAILABLE'});
            return prepare();
          }});
          return combined(...args);
        };
        return Object.assign(dispatch,modelPolicy);
      };
      core = createNaviCore({
        modules, repository, calendarDirectory: calendars, completionFor: scopedCompletion,
        deferExecution: roles.deferExecution, deferWechatExecution: roles.serve && roles.chat,
        wechatDebounceMs: config.queue?.wechatDebounceMs ?? DEFAULT_WECHAT_DEBOUNCE_MS,
        todoRemindersEnabled: config.reminders?.enabled === true, onTiming: ports.onTiming, onTimingError: onError,
        clock: () => new Date(now()).toISOString(), profileSource: ports.profileSource, vocabularySource: ports.vocabularySource,
        authorize: async (scope, authorization) => {
          await authorize(scope, { authorization });
          await onboarding?.assertActive(scope, { authorization });
          return true;
        },
      });
    }
    const memoryDreamEnabled = roles.notify && config.memoryDream?.enabled !== false;
    if (roles.notify && (config.reminders?.enabled || config.briefings?.enabled) || memoryDreamEnabled || roles.sync && config.sync?.enabled) modules ||= await loadLegacyCore(config.legacyDirectory);
    const mirrorReminders = sync && modules?.reminders?.buildWechatReminderJobs ? createMirrorReminderReconciler({ repository, calendarDirectory: guardedCalendars, modules, clock: now }) : undefined;
    const directReminders = roles.notify && modules?.reminders?.buildWechatReminderJobs ? createDirectReminderService({ repository, calendarDirectory: guardedCalendars, modules, clock: now }) : undefined;
    // 原日历和镜像来源分别核对，任一来源尚未确定时不发送旧内容。
    const checkReminderSource = directReminders ? async (scope,job) => { const direct = await directReminders.checkSource(scope,job); if(direct.allow!==true)return direct; return checkMirrorSource ? checkMirrorSource(scope,job) : direct; } : checkMirrorSource;
    // 只有宿主显式启用的复制工作才核对原提醒，门户预览不能触发真实安排。
    async function tickSync(scope, pairId) {
      if (!config.sync?.enabled) throw Object.assign(Error('自动复制尚未启用'), {code:'SYNC_DISABLED'});
      if (!await isActive(scope)) throw Object.assign(Error('Navi已暂停'), {code:'ACCOUNT_PAUSED'});
      const result = await sync.tick(scope, pairId);
      const reminders = mirrorReminders ? await mirrorReminders.reconcile(scope, pairId) : undefined;
      return {...result,...(reminders ? {reminderReconciliation:reminders} : {})};
    }
    const reminders = roles.notify && config.reminders?.enabled ? createReminderWorker({ repository, modules, identity, calendarDirectory: guardedCalendars, isActive: async scope => await isActive(scope) && (!product?.notifications || await product.notifications.remindersAllowed(scope)), checkSource: checkReminderSource, send: ports.sendReminder, clock: now, workerId: config.reminders.workerId, maxPerTick: config.reminders.maxPerTick }) : undefined;
    const briefings = roles.notify && config.briefings?.enabled ? createBriefingWorker({ repository, modules, calendars, identity, isActive, send: ports.sendReminder, clock: now, workerId: config.briefings.workerId, memoryOffersEnabled: memoryDreamEnabled }) : undefined;
    // 手动核对与通知扫描共用同一入口，先整理有来源证明的旧提醒再尝试发送。
    const lastDirectChecks=new Map();
    async function tickReminders(scope,{scheduled=false}={}) { if(!reminders)return{active:false,sent:0,uncertain:0}; const key=JSON.stringify([scope.tenantId,scope.userId]),at=now(),last=lastDirectChecks.get(key); if(directReminders&&await isActive(scope)&&(!scheduled||last===undefined||at<last||at-last>=(config.reminders.reconcileIntervalMs||60000))){await directReminders.reconcile(scope);if(lastDirectChecks.size>=500)lastDirectChecks.delete(lastDirectChecks.keys().next().value);lastDirectChecks.set(key,now());} return reminders.tick(scope); }
    const application = createApplication({ identity, core, calendars, product, sync: config.sync?.enabled ? sync : undefined });
    const server = createHttpServer({ application, ...config.http, onError, portal: portalRouter, hostedDav });
    // 两类发送共享可信接管资格和发送端口，一类扫描异常不阻断另一类核对。
    const afterScope = reminders || briefings ? async scope => {
      const results = await Promise.allSettled([reminders ? observe(scope, 'reminder', () => tickReminders(scope,{scheduled:true})) : undefined, briefings ? observe(scope, 'briefing', () => briefings.tick(scope)) : undefined]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    } : undefined;
    const workerOptions = { repository, identity, now, onError, concurrency: config.queue?.concurrency || 4, intervalMs: config.queue?.intervalMs || 1000, keepAlive: !roles.serve };
    // 空队列也记录扫描完成，不能用没有业务日志推断工作者仍在运行。
    const heartbeat = role => config.operations ? createHeartbeatWriter({filename:path.join(config.operations.heartbeatDirectory,role+'.json'),role,clock:now}) : undefined;
    const chatWorker = roles.chat ? createQueueWorker({ ...workerOptions, onSweep:heartbeat('chat-worker'),
      core: { resumeQueued: async (scope, onWaitUntil) => await isActive(scope) ? observe(scope, 'queue', () => core.resumeQueued(scope, onWaitUntil)) : [] } }) : undefined;
    const notificationWorker = roles.notify && afterScope ? createQueueWorker({ ...workerOptions, onSweep:heartbeat('notification-worker'), afterScope }) : undefined;
    const memoryDream = memoryDreamEnabled ? createNightlyMemoryDream({ repository, modules, calendarDirectory: directory, isActive, clock: now, localHour: config.memoryDream?.localHour }) : undefined;
    // 单次只整理一个人的快照，夜间读取和整理不占用聊天或提醒的工作队列。
    const memoryDreamWorker = memoryDream ? createQueueWorker({ ...workerOptions, concurrency: 1, intervalMs: 60000,
      afterScope: async scope => {
        try { await memoryDream.tick(scope); }
        catch { throw Object.assign(Error('夜间记忆整理失败'), { code: 'MEMORY_DREAM_SCAN_FAILED' }); }
      },
    }) : undefined;
    const syncWorker = roles.sync && config.sync?.enabled && sync ? createQueueWorker({ ...workerOptions, onSweep:heartbeat('sync-worker'), intervalMs: config.sync.intervalMs || 60000, afterScope: async scope => { if (!await isActive(scope)) return; let failed=false;
      if (ports.runPersonalSync) try {
        await ports.runPersonalSync(scope,async target=>{
          await assertActive(scope);
          await repository.transaction(scope,assertPersonalOpenInTransaction);
          await directory.bindSyncAdapter(scope,{target});
          const current=(await directory.listCalendars(scope)).find(row=>row.id===target.calendarId && row.accountId===target.accountId && row.provider==='feishu' && row.writable===true);
          if (!current) throw Error('原个人日历已断开');
        });
      } catch (error) {failed=true;onError(error);}
      for (const pair of await sync.list(scope)) if (pair.state === 'active') { try { await observe(scope, 'sync', () => tickSync(scope, pair.pairId)); } catch (error) { failed=true; onError(error); } } if(failed)throw Object.assign(Error('部分同步尚未完成'),{code:'SYNC_SCAN_FAILED'}); } }) : undefined;
    const worker = workerGroup({ chat: chatWorker, notification: notificationWorker, sync: syncWorker, memoryDream: memoryDreamWorker });
    let startup, closing;
    // 监听成功后才启动恢复，避免服务启动失败却在后台执行业务。
    async function start() {
      if (closing) throw Error('服务已开始停止');
      return startup ||= (async () => { if (roles.serve) await new Promise((resolve, reject) => {
        const fail = error => { server.off('listening', ready); reject(error); };
        const ready = () => { server.off('error', fail); resolve(); };
        server.once('error', fail); server.once('listening', ready); server.listen();
      });
      if(product?.personalLifecycle&&(roles.serve||roles.chat))await recoverPersonalClosures({repository,personalLifecycle:product.personalLifecycle,onError});
      worker.start(); return roles.serve ? server.address() : { role: roles.role }; })();
    }
    // 先停止接收和队列扫描，等待已有请求，再关闭自己创建的连接池。
    async function close() {
      return closing ||= (async () => {
        await startup?.catch(() => {});
        const drained = server.listening ? new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve();
        server.closeIdleConnections();
        try { await Promise.all([worker.stop(), drained]); }
        finally { await ownedPool?.end(); }
      })();
    }
    return { repository, secretStore, identity, calendars, core, application, server, worker, chatWorker, notificationWorker, syncWorker, memoryDreamWorker, product, sync, portal, hosted, tickSync, roles, reminders, briefings, tickReminders, tickBriefings: scope => briefings ? briefings.tick(scope) : Promise.resolve({ active: false, sent: 0, uncertain: 0 }), start, close };
  } catch (error) { await ownedPool?.end(); throw error; }
}
