// 本人通知设置复用原提醒归属；新微信身份只在空白个人范围初始化，不接管历史任务。
import { randomUUID } from 'node:crypto';
import { normalizeScope } from '../persistence/shared.mjs';
import { briefingSettings, BRIEFING_DEFAULTS } from '../delivery/briefings.mjs';

const USER='core_user', OWNER='reminder_owner';
// 只公开固定错误，不传播身份、密文或日历供应商的异常正文。
export class NotificationSettingsError extends Error { constructor(code,message){super(message);this.name='NotificationSettingsError';this.code=code;} }
// 页面只提交通知选择，不允许替换微信目标或接管代际。
function fields(value,allowed){if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.keys(value).some(key=>!allowed.includes(key)))throw new NotificationSettingsError('INVALID_NOTIFICATION_INPUT','请核对通知设置。');}
// 时区必须明确，不能沿用服务器所在地区来解释个人钟点。
function timezone(value){try{if(typeof value!=='string'||!value)throw Error();new Intl.DateTimeFormat('en',{timeZone:value});return value;}catch{throw new NotificationSettingsError('INVALID_NOTIFICATION_TIMEZONE','请选择有效时区。');}}
// 通知时间保持24小时制，页面不接受日期或自然语言动作。
function time(value){if(typeof value!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(value))throw new NotificationSettingsError('INVALID_NOTIFICATION_TIME','请填写有效的通知时间。');return value;}
// 当前绑定的真实目标来自身份服务，页面不能自报接收账号。
function route(binding){for(const key of ['receivingAccountId','platformUserId'])if(typeof binding[key]!=='string'||!/^[A-Za-z0-9_.:@-]{1,160}$/.test(binding[key]))throw new NotificationSettingsError('NOTIFICATION_ROUTE_UNAVAILABLE','当前微信通知路线还需要核对。');return{bindingId:binding.bindingId,receivingAccountId:binding.receivingAccountId,platformUserId:binding.platformUserId};}
// 暂停产品时仍可以关闭通知，但不能重新开启主动消息。
function enableChange(before, after) {
  return !before.remindersEnabled && after.remindersEnabled ||
    !before.morningEnabled && after.morningEnabled ||
    !before.eveningEnabled && after.eveningEnabled ||
    after.morningEnabled && before.quietWeekendMorning !== false && after.quietWeekendMorning === false;
}

// 页面展示和暂停时的保护判断共用同一份开关，旧档案默认周末静默。
function switches(owner, briefing = owner?.briefing ?? {}) {
  const modes = briefing.modes || BRIEFING_DEFAULTS.modes;
  return {
    remindersEnabled: owner?.notifications?.remindersEnabled !== false,
    morningEnabled: briefing.enabled === true && modes.includes('morning'),
    eveningEnabled: briefing.enabled === true && modes.includes('evening'),
    quietWeekendMorning: briefing.quietWeekendMorning ?? BRIEFING_DEFAULTS.quietWeekendMorning,
  };
}

export function createNotificationSettings({repository,identity,calendars,authorize,assertActive,clock=Date.now}){
 if(!repository?.transaction||!repository?.read||!identity?.listWechatBindingsForScope||!calendars?.getDefaultTarget||typeof authorize!=='function')throw new TypeError('通知设置需要本人身份与日历目录。');
 // 每次读取或提交都复查成员与当前会话。
 async function actor(scope,context){scope=normalizeScope(scope);if(await authorize(scope,context)===false)throw new NotificationSettingsError('NOTIFICATION_UNAUTHORIZED','请重新打开日历设置。');return scope;}
 // 使用原个人早晚报配置，仅在尚未选择时区时回退到本人日历。
 async function project(scope, owner) {
  const target = await calendars.getDefaultTarget(scope);
  const zone = timezone(owner?.briefing?.timezone || target?.timezone || 'Asia/Shanghai');
  const briefing = owner?.briefing ? briefingSettings(owner.briefing, zone) : BRIEFING_DEFAULTS;
  return {
    available: true, connected: owner?.mode === 'candidate', ...switches(owner, briefing),
    morningTime: briefing.morningTime, eveningTime: briefing.eveningTime, timezone: zone,
  };
 }
 // 新用户的归属只建立一次，原迁移记录和既有私人物料不会被当成空账户。
 async function initialize(scope,input,context={}){fields(input,['bindingId']);scope=await actor(scope,context);if(context.authorization?.kind!=='wechat'||context.authorization.id!==input.bindingId)throw new NotificationSettingsError('NOTIFICATION_UNAUTHORIZED','请从本人微信完成接入。');const bindings=(await identity.listWechatBindingsForScope(scope,context)).items,binding=bindings.find(item=>item.bindingId===input.bindingId&&item.status==='active');if(!binding)throw new NotificationSettingsError('NOTIFICATION_UNAUTHORIZED','当前微信绑定已失效。');
  return repository.transaction(scope,async tx=>{const owner=await tx.get(USER,OWNER);if(owner)return{initialized:false,preserved:true};for(const id of ['reminders','todos'])if(await tx.get(USER,id))return{initialized:false,needsReview:true};if((await tx.list('deliveries',{limit:1})).length)return{initialized:false,needsReview:true};await tx.put(USER,OWNER,{mode:'candidate',epoch:randomUUID(),route:route(binding),notifications:{remindersEnabled:true},briefing:{enabled:false},createdAt:clock(),origin:'native-wechat'},{expectedRevision:0});return{initialized:true};});
 }
 // 页面不展示接管代际、绑定编号和任何其他成员的信息。
 async function view(scope,context={}){scope=await actor(scope,context);return project(scope,(await repository.read(scope,USER,OWNER))?.data);}
 // 本人提交选择只改通知字段，原任务、发送回执和来源映射继续保留。
 async function update(scope, input, context = {}) {
  const required = ['remindersEnabled', 'morningEnabled', 'eveningEnabled'];
  fields(input, [...required, 'morningTime', 'eveningTime', 'timezone', 'quietWeekendMorning']);
  if (input.quietWeekendMorning !== undefined && typeof input.quietWeekendMorning !== 'boolean') {
    throw new NotificationSettingsError('INVALID_NOTIFICATION_INPUT', '请核对周末早报设置。');
  }
  if (required.some(key => typeof input[key] !== 'boolean')) {
    throw new NotificationSettingsError('INVALID_NOTIFICATION_INPUT', '请选择需要的通知。');
  }
  const zone = timezone(input.timezone), morningTime = time(input.morningTime), eveningTime = time(input.eveningTime);
  scope = await actor(scope, context);
  if (enableChange(await view(scope, context), input)) await assertActive?.(scope, context);
  const allowed = (await identity.listWechatBindingsForScope(scope, context)).items.filter(item => item.status === 'active');
  await repository.transaction(scope, async tx => {
    const row = await tx.get(USER, OWNER);
    if (!row || row.data.mode !== 'candidate' || !allowed.some(item => item.bindingId === row.data.route?.bindingId)) {
      throw new NotificationSettingsError('NOTIFICATION_NOT_CONNECTED', '请先用当前微信完成接入。');
    }
    if ((await tx.get('product_account', 'self'))?.data.status === 'paused' && enableChange(switches(row.data), input)) {
      throw new NotificationSettingsError('ACCOUNT_PAUSED', 'Navi 已暂停，请先恢复使用。');
    }
    const modes = ['morning', 'evening'].filter(mode => input[mode + 'Enabled']);
    const briefing = {
      ...row.data.briefing, enabled: modes.length > 0, modes: modes.length ? modes : BRIEFING_DEFAULTS.modes,
      timezone: zone, morningTime, eveningTime,
    };
    if (input.quietWeekendMorning !== undefined) briefing.quietWeekendMorning = input.quietWeekendMorning;
    briefingSettings(briefing, zone);
    await tx.put(USER, OWNER, {
      ...row.data, notifications: { ...row.data.notifications, remindersEnabled: input.remindersEnabled }, briefing,
    }, { expectedRevision: row.revision });
  });
  return view(scope, context);
 }
 // 提醒工作者只查询开关，不依赖浏览器会话持续有效。
 async function remindersAllowed(scope){return(await repository.read(normalizeScope(scope),USER,OWNER))?.data.notifications?.remindersEnabled!==false;}
 // 所有未知故障只保留固定分类，网页不会看到内部异常。
 function safe(method){return async(...args)=>{try{return await method(...args);}catch(error){if(error instanceof NotificationSettingsError)throw error;throw new NotificationSettingsError('NOTIFICATION_SETTINGS_UNAVAILABLE','通知设置暂时没有保存，请稍后再试。');}};}
 return{initialize:safe(initialize),view:safe(view),update:safe(update),remindersAllowed};
}
