// 受控宿主连接原飞书、微信发送器及个人历史；启动本身不迁移资料或接管提醒。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createRuntime } from '../runtime/index.mjs';
import { loadConfig, readHostFile } from '../runtime/config.mjs';
import { createLegacyFeishuFactory } from './legacy-feishu.mjs';
import { createPersonalAttendeeJobs } from '../sync/personal-attendees.mjs';

// 宿主扩展只包含明确配置路径，不从公开请求加载程序或凭据。
function validateHost(value) {
  if (!value || value.version !== 1 || Object.keys(value).some(key => !['version', 'legacy', 'openclaw', 'personalDirectory'].includes(key))) throw Error('业务宿主配置无效');
  for (const key of ['envFile', 'bindingsFile']) if (!path.isAbsolute(value.legacy?.[key] || '')) throw Error('原日历宿主配置无效');
  if (Object.keys(value.legacy).some(key => !['envFile', 'bindingsFile'].includes(key))) throw Error('原日历宿主配置无效');
  if (value.openclaw && (Object.keys(value.openclaw).some(key => !['home', 'path'].includes(key)) || !path.isAbsolute(value.openclaw.home || '') || !path.isAbsolute(value.openclaw.path || ''))) throw Error('微信发送宿主配置无效');
  if (value.personalDirectory !== undefined && !path.isAbsolute(value.personalDirectory)) throw Error('个人历史目录无效');
  return value;
}

// 文件目录名只由可信scope产生，个人历史与词表不会共用一份全局缓存。
export function personalDirectory(root, scope) { return path.join(root, createHash('sha256').update(JSON.stringify([scope.tenantId, scope.userId])).digest('hex')); }

// 只有完成接管的任务才会到达发送器；实际回执明确区分未发出与结果未知。
export async function createOwnerRuntime(config, hostValue, ports = {}) {
  const host = validateHost(hostValue), load = relative => import(pathToFileURL(path.join(config.legacyDirectory, relative)).href);
  let runtime;
  const personalJobs=config.sync?.enabled && !ports.legacyCalendarFactory ? createPersonalAttendeeJobs({
    getRepository:()=>runtime.repository, openBridge:(...args)=>legacyCalendarFactory(...args), now:ports.now || Date.now,
  }) : undefined;
  const legacyCalendarFactory = ports.legacyCalendarFactory || await createLegacyFeishuFactory({
    legacyDirectory: config.legacyDirectory, bindingsFile: host.legacy.bindingsFile, envFile: host.legacy.envFile, personalJobs, onWriteTiming: ports.onCalendarWriteTiming,
  });
  let sendReminder = ports.sendReminder;
  if (!sendReminder && host.openclaw) {
    const module = await load('live/proactive-delivery.js');
    sendReminder = async request => {
      const target = request.target;
      for (const name of ['receivingAccountId', 'platformUserId']) if (typeof target?.[name] !== 'string' || !/^[A-Za-z0-9_.:@-]{1,160}$/.test(target[name])) throw Error('提醒目标尚未核对');
      const delivery = module.createOpenClawWeixinProactiveDelivery({ openclawHome: host.openclaw.home, openclawPath: host.openclaw.path, accountId: target.receivingAccountId, target: target.platformUserId, transport: 'direct' });
      const result = await delivery.deliver({ key: request.id, clientId: request.attemptId, message: request.payload.message, mode: 'wechat-reminder' });
      return result.ok ? { status: 'sent', receipt: { mode: 'wechat', deliveryId: request.id, attemptId: request.attemptId } } : result.deliveryUncertain ? { status: 'uncertain' } : { status: 'not_sent', reason: '微信发送方确认没有发出' };
    };
  }
  let profileSource = ports.profileSource, vocabularySource = ports.vocabularySource;
  if (host.personalDirectory) {
    const [history, vocabulary] = await Promise.all([load('secretary-memory/file-source.js'), load('secretary-memory/business-vocabulary.js')]);
    const profiles = new Map(), vocabularies = new Map();
    profileSource ||= scope => ({ load: async () => {
      const directory = personalDirectory(host.personalDirectory, scope);
      if (!profiles.has(directory)) {
        const target = await runtime.calendars.getDefaultTarget(scope);
        if (!target) return undefined;
        const adapter = await runtime.calendars.bindAdapter(scope);
        const calendar = { listEvents: async query => { await runtime.identity.assertStoredScope(scope); return adapter.listEvents(query); } };
        if (profiles.size >= 500) profiles.delete(profiles.keys().next().value);
        profiles.set(directory, history.createFileSecretaryProfileSource({ path: path.join(directory, 'history.json'), calendar, timezone: target.timezone }));
      }
      return profiles.get(directory).load();
    } });
    vocabularySource ||= scope => {
      const directory = personalDirectory(host.personalDirectory, scope);
      if (!vocabularies.has(directory)) {
        if (vocabularies.size >= 500) vocabularies.delete(vocabularies.keys().next().value);
        vocabularies.set(directory, vocabulary.createFileBusinessVocabularySource({ path: path.join(directory, 'vocabulary.json') }));
      }
      return vocabularies.get(directory);
    };
  }
  runtime = await createRuntime(config, { ...ports, runPersonalSync:personalJobs?.drain, legacyCalendarFactory, sendReminder, profileSource, vocabularySource });
  return runtime;
}

// 命令行只接收两个配置路径，错误不回显配置、账号或底层异常。
async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== '--config' || args[2] !== '--host-config') throw Error('业务宿主启动参数无效');
  const config = await loadConfig(args[1]);
  // 微信工作进程复用固定阶段计时，只记录超过一秒的阶段和不可反查的轮次编号。
  const onTiming = ['chat-worker', 'combined'].includes(config.role ?? 'combined') ? ({ turnId, phase, startedMs, durationMs, outcome }) => {
    if (durationMs < 1000) return;
    console.info(JSON.stringify({ event: 'navi_turn_timing', turnId, phase, startedMs: Math.round(startedMs), durationMs: Math.round(durationMs), outcome }));
  } : undefined;
  const onCalendarWriteTiming = onTiming ? metric => console.info(JSON.stringify({ event: 'navi_calendar_write_timing', ...metric })) : undefined;
  const runtime = await createOwnerRuntime(config, JSON.parse(await readHostFile(args[3], { privateFile: true })), {
    onTiming, onCalendarWriteTiming, onError: record => console.error(JSON.stringify(record)),
  });
  const close = () => { runtime.close().catch(() => { console.error(JSON.stringify({ code: 'HOST_STOP_FAILED' })); process.exitCode = 1; }); };
  process.once('SIGTERM', close); process.once('SIGINT', close);
  try { await runtime.start(); console.log(JSON.stringify({ service: 'navi-next', status: 'listening' })); }
  catch (error) { await runtime.close(); throw error; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main().catch(() => { console.error(JSON.stringify({ code: 'OWNER_HOST_START_FAILED' })); process.exitCode = 1; });
