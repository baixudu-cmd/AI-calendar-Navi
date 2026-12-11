// 个人资料只有在旧合同结构可识别时才能启用；其余原文留在来源档案等待核对。
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const keys=(value,allowed)=>object(value)&&Object.keys(value).every(key=>allowed.includes(key));
const instant=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const clock=value=>typeof value==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const name=value=>typeof value==='string'&&value.length>=2&&value.length<=60&&value.trim()===value&&/^[\p{L}\p{N} .&·（）()+_-]+$/u.test(value)&&!/(?:服务器|系统提示|提示词|密钥|令牌|模型|管理员|执行命令|忽略.*(?:指令|规则)|https?|Bearer|access_token|refresh_token|api_key|password|sk-)/i.test(value);
// 已确认的记忆沿用原来的有限业务字段，禁止自由指令变成有效习惯。
function businessMemory(value){
 if(keys(value,['kind','entityKind','alias','canonical'])&&value.kind==='alias')return ['organization','person','project'].includes(value.entityKind)&&name(value.alias)&&name(value.canonical)&&value.alias.normalize('NFKC').toLowerCase()!==value.canonical.normalize('NFKC').toLowerCase();
 if(!object(value)||!['meetings','planning'].includes(value.scope)||value.subject!==undefined&&!name(value.subject))return false;
 if(value.kind==='time_window')return keys(value,['kind','scope','subject','window','mode'])&&['morning','afternoon','evening'].includes(value.window)&&['prefer','avoid'].includes(value.mode);
 if(value.kind==='time_boundary')return keys(value,['kind','scope','subject','earliestStart','latestEnd'])&&(value.earliestStart!==undefined||value.latestEnd!==undefined)&&(value.earliestStart===undefined||clock(value.earliestStart))&&(value.latestEnd===undefined||clock(value.latestEnd))&&(!value.earliestStart||!value.latestEnd||value.earliestStart<value.latestEnd);
 return false;
}
// 记忆文档必须有不重复的业务编号、版本和确认时间，损坏条目不能静默过滤。
function confirmed(value){const seen=new Set();return keys(value,['version','updatedAt','entries'])&&value.version===1&&instant(value.updatedAt)&&Array.isArray(value.entries)&&value.entries.length<=256&&value.entries.every(entry=>{if(!keys(entry,['id','revision','memory','status','confirmedAt'])||typeof entry.id!=='string'||!/^[a-zA-Z0-9:_-]{1,100}$/.test(entry.id)||seen.has(entry.id)||!Number.isSafeInteger(entry.revision)||entry.revision<1||!['active','revoked'].includes(entry.status)||!instant(entry.confirmedAt)||!businessMemory(entry.memory))return false;seen.add(entry.id);return true;});}
// 经验文档保留候选/拒绝状态、观察和整理批次，不把观察自动转成已确认记忆。
function experience(value){return keys(value,['observations','entries','dreamRuns'])&&Array.isArray(value.observations)&&Array.isArray(value.entries)&&Array.isArray(value.dreamRuns)&&value.observations.every(row=>object(row)&&typeof row.id==='string'&&instant(row.observedAt)&&typeof row.requestId==='string'&&typeof row.actionType==='string'&&typeof row.ok==='boolean'&&typeof row.reply==='string')&&value.entries.every(row=>object(row)&&typeof row.id==='string'&&typeof row.summary==='string'&&Array.isArray(row.sourceIds)&&row.sourceIds.every(id=>typeof id==='string')&&['pending_note','interaction_history','preference_candidate','correction_signal','recurring_pattern','schedule_candidate'].includes(row.kind)&&['candidate','stable','stale','rejected'].includes(row.status)&&Number.isFinite(row.confidence)&&row.confidence>=0&&row.confidence<=1&&Number.isSafeInteger(row.reinforcementCount)&&row.reinforcementCount>=0&&instant(row.firstSeenAt)&&instant(row.lastSeenAt)&&instant(row.updatedAt))&&value.dreamRuns.every(row=>object(row)&&typeof row.runId==='string'&&instant(row.ranAt)&&instant(row.since)&&Number.isSafeInteger(row.observationCount)&&row.observationCount>=0&&Number.isSafeInteger(row.entryCount)&&row.entryCount>=0);}
// 调用方只在单一来源下启用可识别资料，多来源始终由人工选择合并规则。
export function recognizedPersonalSnapshot(kind,value){return kind==='confirmed_memory'?confirmed(value):kind==='experience'?experience(value):false;}
