// 来源引用、共享账本范围和排队上限均由宿主配置，不能使用聊天正文决定来源。
import {createHash} from 'node:crypto';
import {normalizeScope,scopeKey} from '../persistence/shared.mjs';
import {UsageError,exact,usageWindow,count} from './usage-contracts.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
// 默认连接与同名的独立来源使用不同引用，不会误合并账本。
export function modelSourceRef(value){
 exact(value,['kind','id']);
 if(value.kind==='default'&&value.id===undefined)return {kind:'default'};
 if(value.kind==='named'&&typeof value.id==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(value.id)&&!['__proto__','prototype','constructor'].includes(value.id))return {kind:'named',id:value.id};
 throw new UsageError('INVALID_MODEL_SOURCE','模型来源引用无效。');
}
// 来源账本使用独立宿主范围，普通身份接口不会返回这一范围。
export function modelSourceScope(source){return {tenantId:'navi-internal-model-sources',userId:'source_'+hash(JSON.stringify(modelSourceRef(source)))};}
// 成员只以不可逆摘要参与公平排队，不把个人原文放进共享队列。
export function sourceSubject(scope){return hash(scopeKey(normalizeScope(scope)));}
// 供应商调用编号同时绑定成员，避免两个成员相同本地编号发生碰撞。
export function sourceCallId(scope,callId){if(typeof callId!=='string'||!callId||callId.length>500||/[\x00-\x1f\x7f]/.test(callId))throw new UsageError('INVALID_CALL_ID','模型调用编号无效。');return 'source-call:'+hash(JSON.stringify([normalizeScope(scope),callId]));}
// 共享来源必须有明确总并发与等待界限，不能将个人策略误作来源策略。
export function sourcePolicy(value){
 exact(value,['source','enabled','period','timezone','tokenLimit','callLimit','maxConcurrentCalls','reservationTokens','maxWaitMs','pollMs','maxQueued','maxQueuedPerUser']);
 const source=modelSourceRef(value.source);usageWindow({...value,enabled:true},0);
 for(const key of ['reservationTokens','maxConcurrentCalls','maxWaitMs','pollMs','maxQueued','maxQueuedPerUser'])count(value[key],key);
 if(typeof value.enabled!=='boolean'||value.reservationTokens<1||value.maxConcurrentCalls<1||value.maxConcurrentCalls>32||value.maxWaitMs<1||value.maxWaitMs>30000||value.pollMs<1||value.pollMs>1000||value.pollMs>value.maxWaitMs||value.maxQueued<1||value.maxQueued>1000||value.maxQueuedPerUser<1||value.maxQueuedPerUser>value.maxQueued)throw new UsageError('INVALID_SOURCE_POLICY','共享来源排队策略无效。');
 return {...structuredClone(value),source};
}
