// 持久投递只管理领取、权限重查和真实回执；发送未知不自动重发，网络始终位于事务外。
import { randomUUID, createHash } from 'node:crypto';
import { assertName, cloneData, normalizeScope, scopeKey, nextNumber, RepositoryError } from '../persistence/shared.mjs';
import {assertPersonalOpenInTransaction} from '../product/personal-contracts.mjs';
const COLLECTION = 'deliveries';
// 领取代际和随机凭据共同证明所有权，旧执行者不能提交新代际结果。
export class DeliveryOwnershipError extends RepositoryError {
  constructor() { super('DELIVERY_OWNERSHIP_LOST','投递领取权已失效，不能提交结果。'); }
}
// 时间支持明确ISO或毫秒，所有持久化使用毫秒。
function time(value) { const result=typeof value==='string'?Date.parse(value):value; if(!Number.isSafeInteger(result)||result<0)throw new RepositoryError('INVALID_DELIVERY_TIME','投递时间无效。'); return result; }
// 相同业务数据的属性排列不同仍视为同一稳定投递。
function stable(value) { if(Array.isArray(value))return value.map(stable);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])]));return value; }
// 显式指定到期时间时参与内容身份，未指定时允许同一业务在不同轮询时刻去重。
function fingerprintOf(channel,target,payload,dueAt) { return createHash('sha256').update(JSON.stringify(stable({channel,target,payload,...(dueAt!==undefined?{dueAt}:{})}))).digest('hex'); }
// 所有工作者标识与通道都使用有限业务名称。
function label(value) { if(typeof value!=='string'||!value.trim()||value.length>200||/[\x00-\x1f]/.test(value))throw new RepositoryError('INVALID_DELIVERY_FIELD','投递通道或执行者标识无效。');return value; }
// 错误说明限制长度，不保存异常堆栈或底层凭据。
function reason(value, fallback) { return typeof value==='string'&&value.trim()?value.slice(0,500):fallback; }
// 构造投递服务不发送消息；宿主必须明确提供权限核对函数才能开始发送。
export function createDeliveryService({repository,clock=Date.now,authorize,authorizeTransaction,onSettled,leaseMs=30000}={}) {
  if(!repository?.transaction||!repository?.read||!repository?.list)throw new RepositoryError('INVALID_REPOSITORY','投递需要持久仓库。');
  const duration=value=>{if(!Number.isSafeInteger(value)||value<1||value>3600000)throw new RepositoryError('INVALID_LEASE','领取期限无效。');return value;};
  duration(leaseMs);
  const instant=()=>time(clock());
  const claimOf=record=>({id:record.id,workerId:record.data.ownerId,generation:record.data.generation,token:record.data.claimToken,leaseUntil:record.data.leaseUntil,delivery:cloneData(record.data)});
  const owned=(record,claim,statuses)=>{
    const data=record?.data;
    if(!data||!claim||record.id!==claim.id||data.ownerId!==claim.workerId||data.generation!==claim.generation||data.claimToken!==claim.token||!statuses.includes(data.status)||data.leaseUntil<=instant())throw new DeliveryOwnershipError();
    return data;
  };
  // 更新前在同一事务核对领取代际，更新函数可以读取关联的业务记录。
  const change = async (scope, claim, statuses, update) => repository.transaction(scope, async tx => {
    if (statuses.includes('claimed')) await assertPersonalOpenInTransaction(tx);
    const record = await tx.get(COLLECTION, assertName(claim?.id));
    const data = owned(record, claim, statuses);
    return tx.put(COLLECTION, record.id, await update(cloneData(data), tx), { expectedRevision: record.revision });
  });
  const terminal=(data,status,extra={})=>{const next={...data,status,updatedAt:instant(),...extra};delete next.ownerId;delete next.claimToken;delete next.leaseUntil;return next;};
  // 原发送请求收到明确回执后，将回执和提醒状态一起保存；迟到的回执只认原请求编号。
  async function finishDispatch(scope, started, result) {
    const original = started.data;
    return repository.transaction(scope, async tx => {
      const row = await tx.get(COLLECTION, started.id), current = row?.data;
      if (!current || current.attemptId !== original.attemptId || current.generation !== original.generation)
        throw new DeliveryOwnershipError();
      const accepted = result?.status === 'sent' &&
        (result.receipt?.attemptId === undefined || result.receipt.attemptId === original.attemptId);
      if (current.status !== 'sending' && !(current.status === 'uncertain' && accepted))
        return row;
      let status = 'uncertain', fields = { reason: '发送方未提供可核对的确定结果。' };
      if (accepted) {
        status = 'sent';
        fields = { sentAt: instant(), ...(result.receipt !== undefined ? { receipt: cloneData(result.receipt) } : {}) };
      } else if (result?.status === 'not_sent' && current.leaseUntil > instant()) {
        status = 'failed';
        fields = { reason: reason(result.reason, '发送方确认未发送。') };
      }
      const next = terminal(current, status, fields);
      if (status === 'sent') delete next.reason;
      const settled = await tx.put(COLLECTION, row.id, next, { expectedRevision: row.revision });
      if (onSettled) await onSettled(tx, settled);
      return settled;
    });
  }
  const service={
    async enqueue(scope,input){
      normalizeScope(scope);assertName(input?.id);const channel=label(input.channel),target=cloneData(input.target),payload=cloneData(input.payload),dueAt=input.dueAt===undefined?instant():time(input.dueAt);
      const fingerprint=fingerprintOf(channel,target,payload,input.dueAt===undefined?undefined:dueAt);
      return repository.transaction(scope,async tx=>{
        await assertPersonalOpenInTransaction(tx);
        const old=await tx.get(COLLECTION,input.id);
        if(old){if(old.data.fingerprint!==fingerprint)throw new RepositoryError('DELIVERY_ID_CONFLICT','同一投递编号对应不同内容，未覆盖原投递。');return old;}
        return tx.put(COLLECTION,input.id,{channel,target,payload,dueAt,fingerprint,status:'pending',generation:0,createdAt:instant(),updatedAt:instant()},{expectedRevision:0});
      });
    },
    async list(scope,options){return repository.list(scope,COLLECTION,options);},
    // 仅明确未发出的失败可按有限次数重新排队，未知、取消和失权状态不能重试。
    async retryNotSent(scope,id,{retryAt=instant(),maxAttempts=3}={}){
      assertName(id);if(!Number.isSafeInteger(maxAttempts)||maxAttempts<1||maxAttempts>10)throw new RepositoryError('INVALID_RETRY','投递重试次数无效。');
      return repository.transaction(scope,async tx=>{const row=await tx.get(COLLECTION,id);if(!row||row.data.status!=='failed'||(row.data.attempts||1)>=maxAttempts)return {scheduled:false};const next=await tx.put(COLLECTION,id,{...row.data,status:'pending',dueAt:time(retryAt),updatedAt:instant()},{expectedRevision:row.revision});return {scheduled:true,record:next};});
    },
    async claim(scope,{workerId,id,leaseMs:ttl=leaseMs}={}){
      workerId=label(workerId);duration(ttl);if(id!==undefined)assertName(id);
      return repository.transaction(scope,async tx=>{
        await assertPersonalOpenInTransaction(tx);
        let cursor=0;
        while(true){
          const records=id?[(await tx.get(COLLECTION,id))].filter(Boolean):await tx.list(COLLECTION,{afterSequence:cursor,limit:200});
          if(!records.length)return undefined;
          for(const record of records){
            const data=record.data,now=instant();cursor=Math.max(cursor,record.sequence);
            // 发送边界已经越过且领取过期时，不能让新工作者猜测未发送。
            if(data.status==='sending'&&data.leaseUntil<=now){await tx.put(COLLECTION,record.id,terminal(data,'uncertain',{reason:'发送执行者失去领取权，结果待核对。'}),{expectedRevision:record.revision});continue;}
            if(!['pending','claimed'].includes(data.status)||data.status==='claimed'&&data.leaseUntil>now||data.dueAt>now)continue;
            const next=await tx.put(COLLECTION,record.id,{...data,status:'claimed',ownerId:workerId,generation:nextNumber(data.generation),claimToken:randomUUID(),leaseUntil:time(now+ttl),updatedAt:now},{expectedRevision:record.revision});
            return claimOf(next);
          }
          if(id||records.length<200)return undefined;
        }
      });
    },
    async renew(scope,claim,{leaseMs:ttl=leaseMs}={}){duration(ttl);const record=await change(scope,claim,['claimed','sending'],data=>({...data,leaseUntil:time(instant()+ttl),updatedAt:instant()}));return claimOf(record);},
    // 只有当前未发送领取可以重建事实；必须先重新领取过期任务，不能覆盖发送中或未知内容。
    async replaceClaimed(scope,claim,{target,payload}={}){
      target=cloneData(target);payload=cloneData(payload);
      const record=await change(scope,claim,['claimed'],data=>{
        const implicit=fingerprintOf(data.channel,data.target,data.payload),explicit=fingerprintOf(data.channel,data.target,data.payload,data.dueAt);
        if(data.fingerprint!==implicit&&data.fingerprint!==explicit)throw new RepositoryError('CORRUPT_DELIVERY','投递内容身份无法核对。');
        const fingerprint=fingerprintOf(data.channel,target,payload,data.fingerprint===implicit?undefined:data.dueAt);
        return {...data,target,payload,fingerprint,leaseUntil:time(instant()+leaseMs),updatedAt:instant(),...(fingerprint!==data.fingerprint?{previousFingerprint:data.fingerprint,repreparedAt:instant(),preparations:nextNumber(data.preparations||0)}:{})};
      });
      return claimOf(record);
    },
    async ack(scope,claim,{receipt}={}){return change(scope,claim,['sending'],data=>terminal(data,'sent',{sentAt:instant(),...(receipt!==undefined?{receipt:cloneData(receipt)}:{})}));},
    async uncertain(scope,claim,{reason:message}={}){return change(scope,claim,['claimed','sending'],data=>terminal(data,'uncertain',{reason:reason(message,'发送结果未知，需要核对。')}));},
    async release(scope,claim,{retryAt,reason:message}={}){return change(scope,claim,['claimed'],data=>terminal(data,'pending',{dueAt:retryAt===undefined?instant():time(retryAt),reason:reason(message,'尚未发送，等待下次领取。')}));},
    async beginSend(scope,claim){
      const record=await repository.read(scope,COLLECTION,assertName(claim?.id));owned(record,claim,['claimed']);
      if(typeof authorize!=='function')throw new RepositoryError('AUTHORIZATION_REQUIRED','发送前需要宿主重新核对通道与成员权限。');
      let allowed=false;
      try {allowed=await authorize({scope:normalizeScope(scope),delivery:cloneData(record.data)});}catch{
        const blocked=await change(scope,claim,['claimed'],data=>terminal(data,'blocked',{reason:'发送前未能完成权限核对。'}));return {allowed:false,record:blocked};
      }
      if(allowed?.deferred===true){const deferred=await change(scope,claim,['claimed'],data=>terminal(data,'pending',{dueAt:instant()+1000,reason:'本人已暂停，尚未发送。'}));return {allowed:false,record:deferred};}
      if(allowed!==true){const denied=await change(scope,claim,['claimed'],data=>terminal(data,'cancelled',{reason:'发送权限已失效，本次未发送。'}));return {allowed:false,record:denied};}
      const sending = await change(scope, claim, ['claimed'], async (data, tx) => {
        // 发信权限若依赖同仓库的业务记录，在越过发送边界的事务中再次检查。
        if (authorizeTransaction) {
          const allowed = await authorizeTransaction(tx, data);
          if (allowed?.deferred === true) return terminal(data, 'pending', { dueAt: instant() + 1000, reason: '本人已暂停，尚未发送。' });
          if (allowed !== true) return terminal(data, 'cancelled', { reason: '发送权限已失效，本次未发送。' });
        }
        return { ...data, status: 'sending', attemptId: randomUUID(), attempts: (data.attempts || 0) + 1, startedAt: instant(), updatedAt: instant() };
      });
      return { allowed: sending.data.status === 'sending', record: sending };
    },
    async dispatch(scope,claim,send){
      if(typeof send!=='function')throw new RepositoryError('INVALID_SENDER','需要宿主提供发送函数。');
      const started=await service.beginSend(scope,claim);if(!started.allowed)return started.record;
      let result;
      try {result=await send({id:started.record.id,attemptId:started.record.data.attemptId,idempotencyKey:createHash('sha256').update(scopeKey(scope)+'\0'+started.record.id).digest('hex'),channel:started.record.data.channel,target:cloneData(started.record.data.target),payload:cloneData(started.record.data.payload)});}catch{
        result = { status: 'uncertain' };
      }
      return finishDispatch(scope, started.record, result);
    },
  };
  return service;
}
