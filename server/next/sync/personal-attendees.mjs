// 个人飞书同步只保存真实创建产生的来源编号，工作进程按本人范围恢复并核对。
import { createHash, randomUUID } from 'node:crypto';
import { assertPersonalOpenInTransaction } from '../product/personal-contracts.mjs';

const jobs = 'feishu_personal_sync', active = 'active';
const leaseMs = 90000, maxPending = 1024;

// 相同请求、目标和参与人只领取一次，凭据和日程正文不进入任务。
function digest(parts) { return createHash('sha256').update(JSON.stringify(parts)).digest('hex'); }
export function recipientKey(app, person) { return digest([app, person]); }

// 工作区关闭只等待已经进入外发窗口的任务；普通积压及只读核对不会挡住关闭。
export async function countSendingAttendees(tx,at) {
  const pending=(await tx.get(jobs,active))?.data.ids || [];
  let count=0;
  for (const id of pending) {
    const job=(await tx.get(jobs,id))?.data;
    if (job?.state==='sending' && job.next>at) count++;
  }
  return count;
}

// 写前保存意图，创建后只等待本地持久化；个人同步使用独立的领取和回执。
export function createPersonalAttendeeJobs({ getRepository, openBridge, now = Date.now }) {
  // 索引和任务状态在同一事务更新，完成历史不进入每次扫描。
  async function changeIndex(tx, id, add) {
    const row = await tx.get(jobs, active), ids = row?.data.ids || [];
    if (ids.includes(id) === add) return;
    if (add && ids.length >= maxPending) throw Error('个人日历同步积压已满');
    await tx.put(jobs, active, {ids: add ? [...ids, id] : ids.filter(value => value !== id)}, {expectedRevision:row?.revision || 0});
  }

  // 没有日程编号的请求只保留写前凭据，恢复时绝不猜测目标或重建。
  async function begin(scope, target, recipient, requestId) {
    const id = digest([target.calendarId, target.bindingId, recipient, requestId]);
    await getRepository().transaction(scope, async tx => {
      await assertPersonalOpenInTransaction(tx);
      const prior=await tx.get(jobs,id);
      if (prior && prior.data.state!=='not_created') throw Error('创建已有凭据，请核对日程');
      await changeIndex(tx, id, true);
      await tx.put(jobs, id, {target, recipient, state:'creating', next:now() + leaseMs},{expectedRevision:prior?.revision || 0});
    });
    return id;
  }

  // 本地确认仍未发出或供应商明确拒绝时释放凭据，未知请求不得调用此方法。
  async function notCreated(scope,id) {
    return getRepository().transaction(scope,async tx=>{
      const row=await tx.get(jobs,id);
      if (!row || !['creating','needs_event_id'].includes(row.data.state)) throw Error('当前创建凭据无法释放');
      await changeIndex(tx,id,false);
      await tx.put(jobs,id,{state:'not_created'},{expectedRevision:row.revision});
    });
  }

  // 保存飞书返回的真实编号；没有收到编号的意图继续保留供核对。
  async function confirm(scope, id, eventId) {
    if (typeof eventId !== 'string' || !eventId.trim() || eventId.length > 4096 || /[\x00-\x1f\x7f]/.test(eventId)) throw Error('日程编号无效');
    return getRepository().transaction(scope, async tx => {
      const row = await tx.get(jobs, id);
      if (row?.data.state==='linked') {
        const linked=await tx.get(jobs,row.data.eventKey);
        if (linked?.data.eventId===eventId) return;
      }
      if (!row || !['creating', 'needs_event_id'].includes(row.data.state)) throw Error('缺少创建凭据');
      // 两个上游请求可能确认了同一日程；共用一份个人同步回执。
      const eventKey=digest(['event',row.data.target.calendarId,row.data.target.bindingId,row.data.recipient,eventId]);
      await changeIndex(tx,id,false);
      if (!await tx.get(jobs,eventKey)) {
        await changeIndex(tx,eventKey,true);
        await tx.put(jobs,eventKey,{target:row.data.target,recipient:row.data.recipient,eventId,state:'pending',next:0});
      }
      await tx.put(jobs,id,{state:'linked',eventKey},{expectedRevision:row.revision});
    });
  }

  // 取得单次领取；请求发出后进程退出，下一次只读核对，不重复添加。
  async function claim(scope, id) {
    return getRepository().transaction(scope, async tx => {
      await assertPersonalOpenInTransaction(tx);
      const row = await tx.get(jobs, id);
      if (!row || row.data.next > now()) return;
      if (row.data.state === 'creating') {
        await tx.put(jobs, id, {...row.data,state:'needs_event_id'}, {expectedRevision:row.revision});
        await changeIndex(tx,id,false);
        return {needsReview:true};
      }
      if (!['pending','claimed','sending','verify'].includes(row.data.state)) return;
      const saved = {...row.data, state:'claimed', verifyOnly:!!row.data.verifyOnly || ['sending','verify'].includes(row.data.state), token:randomUUID(), next:now()+leaseMs};
      await tx.put(jobs,id,saved,{expectedRevision:row.revision});
      return saved;
    });
  }

  // 状态只由当前领取者推进；超时的旧进程不能覆盖新进程的回执。
  async function transition(scope,id,token,patch,{finish=false,checkLease=false}={}) {
    return getRepository().transaction(scope,async tx => {
      if (checkLease) await assertPersonalOpenInTransaction(tx);
      const row = await tx.get(jobs,id);
      if (!row || row.data.token !== token || checkLease && row.data.next <= now()) throw Error('个人同步领取已失效');
      await tx.put(jobs,id,{...row.data,...patch},{expectedRevision:row.revision});
      if (finish) await changeIndex(tx,id,false);
    });
  }

  // 发送前把状态持久化，网络中断或超时只能触发只读核对。
  async function process(scope,id,authorize) {
    const job=await claim(scope,id);
    if (!job) return;
    if (job.needsReview) throw Object.assign(Error('创建结果需要核对'),{code:'PERSONAL_SYNC_NEEDS_EVENT_ID'});
    let attempted=job.verifyOnly;
    try {
      const beforeWrite=async()=>{
        if (attempted) throw Error('个人日历写入已经发出，需先核对');
        await authorize(job.target);
        await transition(scope,id,job.token,{state:'sending',verifyOnly:true,next:now()+leaseMs},{checkLease:true});
        attempted=true;
        return true;
      };
      await authorize(job.target);
      const port=await openBridge(scope,job.target,{beforeWrite});
      const found=await port.personalAttendeeStatus(job.eventId,job.recipient);
      if (found === 'absent' && !job.verifyOnly) {
        await port.addPersonalAttendee(job.eventId,job.recipient);
        if (await port.personalAttendeeStatus(job.eventId,job.recipient)!=='present') throw Error('尚未在日程里读到本人');
      } else if (found !== 'present' && found !== 'deleted') {
        throw Error('个人日历同步仍待核对');
      }
      await transition(scope,id,job.token,{state:found==='deleted'?'deleted':'done',token:null,next:0},{finish:true});
    } catch (error) {
      if (error?.code==='PERSONAL_ATTENDEE_NOT_ADDED') attempted=false;
      const failures=(job.failures || 0)+1;
      await transition(scope,id,job.token,{state:attempted?'verify':'pending',token:null,verifyOnly:attempted,failures,next:now()+Math.min(3600000,30000*2**Math.min(failures-1,7))});
      throw Object.assign(Error('个人日历同步仍待核对'),{code:'PERSONAL_SYNC_PENDING',cause:error});
    }
  }

  // 每次优先处理已到期的小批任务；其他账户和已有镜像复制各自运行。
  async function drain(scope,authorize) {
    const index=await getRepository().read(scope,jobs,active);
    let processed=0, failed;
    for (const id of index?.data.ids || []) {
      if (processed >= 5) break;
      const row=await getRepository().read(scope,jobs,id);
      if (!row || row.data.next>now()) continue;
      processed++;
      try { await process(scope,id,authorize); } catch (error) { failed=error; }
    }
    if (failed) throw failed;
  }
  return {begin,confirm,notCreated,drain};
}
