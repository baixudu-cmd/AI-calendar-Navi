// 共享来源的持久轮流领取队列；仅等待中的票据可过期，执行票据只按进程证明确认中断。
import {callKey,UsageError,same} from './usage-contracts.mjs';
import {usageOwner} from './usage-owner-contract.mjs';
const COLLECTION='model_source_admission';
// 队列资料损坏时停止领取，不猜测空闲容量。
function state(value){
 const result=value===undefined?{version:1,lastSubject:null,tickets:[]}:value;
 if(!result||typeof result!=='object'||Array.isArray(result)||result.version!==1||!(result.lastSubject===null||typeof result.lastSubject==='string'&&/^[a-f0-9]{64}$/.test(result.lastSubject))||!Array.isArray(result.tickets)||result.tickets.length>1032||result.tickets.some(t=>!/^call_[a-f0-9]{64}$/.test(t.id)||!/^[a-f0-9]{64}$/.test(t.subject)||!['queued','active'].includes(t.state)||!Number.isSafeInteger(t.deadline)||!Number.isSafeInteger(t.createdAt)||t.createdAt<0||t.deadline<t.createdAt||t.deadline>t.createdAt+30000))throw new UsageError('SOURCE_QUEUE_INCOMPLETE','共享模型排队资料需要核对。');
 const ids=new Set();for(const ticket of result.tickets){usageOwner(ticket.owner);if(ids.has(ticket.id))throw new UsageError('SOURCE_QUEUE_INCOMPLETE','共享模型排队资料需要核对。');ids.add(ticket.id);}
 return result;
}
// 全部队列变更在来源范围事务内完成，独立进程不能同时越过同一容量。
export function createSourceAdmission({repository,ownerSource,clock=Date.now}={}){
 if(!repository?.transaction||!repository?.read||typeof ownerSource?.current!=='function'||typeof ownerSource?.isStopped!=='function')throw new UsageError('MISSING_SOURCE_ADMISSION_PORT','共享来源需要持久队列及进程证明。');
 // 只清除已证明退出的领取者；排队截止不用于判断正在运行的模型是否结束。
 async function recover(scope){
  const row=await repository.read(scope,COLLECTION,'current'),old=state(row?.data),stopped=new Map(),finished=new Set();
  for(const ticket of old.tickets){if(ticket.state==='active'){const call=await repository.read(scope,'model_usage_calls',ticket.id);if(['settled','released'].includes(call?.data.state))finished.add(ticket.id);}const key=JSON.stringify(ticket.owner);if(!stopped.has(key))stopped.set(key,await ownerSource.isStopped(ticket.owner));}
  return repository.transaction(scope,async tx=>{const current=await tx.get(COLLECTION,'current'),value=state(current?.data),tickets=value.tickets.filter(ticket=>{const prior=old.tickets.find(t=>t.id===ticket.id);return !(prior&&same(prior,ticket)&&(finished.has(ticket.id)||stopped.get(JSON.stringify(ticket.owner))===true||ticket.state==='queued'&&ticket.deadline<=clock()));});if(tickets.length!==value.tickets.length)await tx.put(COLLECTION,'current',{...value,tickets},{expectedRevision:current?.revision||0});});
 }
 // 同一成员的等待数量有界；编号重用不重新加入队列。
 async function enqueue(scope,{callId,subject,policy}){
  const id=callKey(callId),owner=usageOwner(await ownerSource.current()),at=clock();
  await repository.transaction(scope,async tx=>{const row=await tx.get(COLLECTION,'current'),value=state(row?.data);if(value.tickets.some(t=>t.id===id))throw new UsageError('SOURCE_CALL_ALREADY_RECORDED','这次来源调用已有记录，未重复提交。');const waiting=value.tickets.filter(t=>t.state==='queued');if(waiting.length>=policy.maxQueued||waiting.filter(t=>t.subject===subject).length>=policy.maxQueuedPerUser)throw new UsageError('SOURCE_QUEUE_FULL','共享模型正在处理较多请求，请稍后再试。');await tx.put(COLLECTION,'current',{...value,tickets:[...value.tickets,{id,subject,owner,state:'queued',createdAt:at,deadline:at+policy.maxWaitMs}]},{expectedRevision:row?.revision||0});});return id;
 }
 // 优先选择上次领取者之外最早等待的成员，同一成员内部仍按接收顺序。
 async function claim(scope,id,policy){
  const owner=usageOwner(await ownerSource.current());
  return repository.transaction(scope,async tx=>{const row=await tx.get(COLLECTION,'current'),value=state(row?.data),self=value.tickets.find(t=>t.id===id);if(!self||!same(self.owner,owner))throw new UsageError('SOURCE_QUEUE_TICKET_LOST','这次来源排队已结束，请重新交代。');if(self.state==='active')throw new UsageError('SOURCE_CALL_ALREADY_RECORDED','这次来源调用已经领取。');if(self.deadline<=clock())throw new UsageError('SOURCE_QUEUE_TIMEOUT','共享模型仍在忙，本次尚未提交。');if(value.tickets.filter(t=>t.state==='active').length>=policy.maxConcurrentCalls)return false;const waiting=value.tickets.filter(t=>t.state==='queued'),next=waiting.find(t=>t.subject!==value.lastSubject)||waiting[0];if(next?.id!==id)return false;await tx.put(COLLECTION,'current',{...value,lastSubject:self.subject,tickets:value.tickets.map(t=>t.id===id?{...t,state:'active'}:t)},{expectedRevision:row.revision});return true;});
 }
 // 只有协调器在未开始或结算成功后结束票据，不提供公开业务端口。
 async function finish(scope,id){await repository.transaction(scope,async tx=>{const row=await tx.get(COLLECTION,'current');if(!row)return;const value=state(row.data),tickets=value.tickets.filter(t=>t.id!==id);if(tickets.length!==value.tickets.length)await tx.put(COLLECTION,'current',{...value,tickets},{expectedRevision:row.revision});});}
 return {recover,enqueue,claim,finish};
}
