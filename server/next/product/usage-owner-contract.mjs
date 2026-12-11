// 计量服务只接受宿主提供的进程证明；不包含机器原始标识或用户正文。
import {UsageError} from './usage-contracts.mjs';
export const MAX_MANAGED_CALLS=1000;
// 固定字段避免将任意宿主信息写入用量记录。
export function usageOwner(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='bootId,hostId,pid,startTicks'||!/^[a-f0-9]{64}$/.test(value.hostId)||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.bootId)||!Number.isSafeInteger(value.pid)||value.pid<1||typeof value.startTicks!=='string'||!/^\d{1,30}$/.test(value.startTicks))throw new UsageError('INVALID_USAGE_OWNER','模型调用的宿主进程证明无效。');
 return {hostId:value.hostId,bootId:value.bootId,pid:value.pid,startTicks:value.startTicks};
}
// 活跃索引严格有界；旧版本的无索引计数继续保留。
export function managedIds(active){
 const ids=active?.managedCallIds??[];
 if(!Array.isArray(ids)||ids.length>MAX_MANAGED_CALLS||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!/^call_[a-f0-9]{64}$/.test(id)))throw new UsageError('USAGE_STATE_INCOMPLETE','模型用量索引需要核对。');
 return ids;
}
// 结束单个调用时保留其他在途调用及兼容字段。
export function finishActive(active,id,inFlight){return {...active,inFlight,managedCallIds:managedIds(active).filter(value=>value!==id)};}
