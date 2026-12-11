import type {CalendarAgentRequest} from './types.js';
import type {ShortTermState} from '../state/index.js';
import type { TurnReceipt } from '../state/turn-receipts.js';
import type {CalendarAdapter} from '../calendar/action-executor.js';
type RecoveryContext=Pick<CalendarAgentRequest,'state'|'calendar'|'seedStore'|'wechatReminderStore'|'now'|'timezone'|'defaultWechatReminderLeadMinutes'|'saveInteractionState'|'messageId'|'presentation'>;
import { canEvictTurnReceipt } from '../state/turn-receipts.js';
import { createHash } from 'node:crypto';
import { MAX_TURN_RECEIPTS } from '../state/turn-receipts.js';
import { verifyUpdateExecutionResult } from './update-flow.js';
import { calendarEventInterval } from '../calendar/time-interval.js';
import { lastEventStateFromCalendarEvent } from '../state/calendar-event.js';
import { synchronizeCalendarWrite } from './post-write.js';
import { DEFAULT_WECHAT_REMINDER_LEAD_MINUTES } from '../wechat-reminder/index.js';
// 同编号必须已经绑定当前实际对象，旧历史里的另一场修改不能成为恢复依据。
export function canRecoverRelativeReplay(state:ShortTermState,messageId:string|undefined):boolean{
 if(!messageId||state.pending_resolution?.status!=='uncertain'||!state.pending_resolution.expected)return false;
 const prefix=receiptPrefix(state.pending_resolution.expected.eventId),key=messageKey(messageId);
 return !!state.turn_receipts?.some(receipt=>receipt.id.startsWith(prefix)&&receipt.messageId===key&&receipt.status!=='complete');
}
// 原消息已经有写前绑定，重投只读恢复，不从历史或事件编号补猜消息资格。
export async function recoverRepeatedRelativeUpdate(input:RecoveryContext&{requestId:string}){
 const snapshot=input.state.snapshot();
 if(!canRecoverRelativeReplay(snapshot,input.messageId))return;
 const result=await recoverRelativeUpdate(input);
 return {...result,calendarChanged:true,actionType:result.ok?'update_recovered':'rejected',requestId:input.requestId};
}
// 首次相对修改在真正调用日历前绑定原消息；无论下一轮先重投还是先查询，都能完成同一回执。
export function trackRelativeUpdateReceipt(input: RecoveryContext, calendar: CalendarAdapter) : CalendarAdapter {
    if(!input.messageId)return calendar;
    return { ...calendar, async updateEvent(request) {
            const key=messageKey(input.messageId!),id=receiptPrefix(request.eventId)+key,previous=input.state.snapshot().turn_receipts||[];
            if(previous.some(receipt=>receipt.messageId===key))return {ok:false,code:'api_error',message:'这条消息已有执行记录，本次没有再次修改日历。'};
            const retained=[...previous];
            while (retained.length >= MAX_TURN_RECEIPTS) {
                const index = retained.findIndex(receipt => canEvictTurnReceipt(receipt, retained));
                if(index<0)return {ok:false,code:'api_error',message:'之前仍有执行结果待核对，记录已满，本次没有修改日历。'};
                retained.splice(index,1);
            }
            const receipt:TurnReceipt={id,messageId:key,status:'executing',completedCount:0,operationCount:1,createdAt:input.now||new Date().toISOString()};
            input.state.update({turn_receipts:[...retained,receipt]});
            try{await input.saveInteractionState?.();}catch{input.state.update({turn_receipts:previous.length?previous:undefined});return {ok:false,code:'api_error',message:'未能保存调整进度，本次没有修改日历。'};}
            // 明确拒绝才释放资格，失联或不一致回读都保留原消息，不能重算第二次平移。
            const finish=async(status:'complete'|'uncertain'|'not_written')=>{
   const records=input.state.snapshot().turn_receipts||[];
   input.state.update({turn_receipts:status==='not_written'?records.filter(record=>record.id!==id):records.map(record=>record.id===id?{...record,status,completedCount:status==='complete'?1:0}:record)});
   try{await input.saveInteractionState?.();}catch{console.warn('相对调整结果未获保存确认，保留写前消息绑定。');}
  };
            try{
   const result=await calendar.updateEvent(request);
   const action={type:'update_event' as const,target:{kind:'last_event' as const,eventId:request.eventId},patch:request.patch};
   await finish(result.ok?verifyUpdateExecutionResult(action,result.data).ok?'complete':'uncertain':['network_error','invalid_response'].includes(result.code)?'uncertain':'not_written');
   return result;
  }catch(error){await finish('uncertain');throw error;}
        } };
}
// 原日期与新日期只读覆盖后，事件ID及全部期望字段一致才恢复上下文和该事件提醒。
export async function recoverRelativeUpdate(input: RecoveryContext) : Promise<{ok:boolean;reply:string;postWriteWarning?:string}> {
    const pending=input.state.snapshot().pending_resolution,expected=pending?.expected;
    const unknown = { ok: false, reply: input.presentation === 'wechat'
      ? '我查了实际日历，还无法确认上次修改的结果。我保留了记录，没有重复提交。'
      : '我已尝试只读核对，但还无法确认上次时间调整的结果。我保留了记录，没有再次调整。' };
    if(pending?.status!=='uncertain'||!expected)return unknown;
    const old=pending.candidates.find(candidate=>candidate.eventId===expected.eventId);
    if(!old)return unknown;
    const dates=[old.date,old.endDate||old.date,expected.event.start.slice(0,10),expected.event.end!.slice(0,10)].sort();
    try {
        const listed=await input.calendar.listEvents({range:{startDate:dates[0],endDate:dates[dates.length-1]}});
        if(!listed.ok||!Array.isArray(listed.data)||(listed as any).partial===true||(listed as any).complete===false||listed.data.some(event=>!event||typeof event.id!=='string'||!event.id||!event.end||!calendarEventInterval(event)))return unknown;
        const matches=listed.data.filter(event=>event.id===expected.eventId);
        const action={type:'update_event' as const,target:{kind:'last_event' as const,eventId:expected.eventId},patch:expected.patch};
        if(matches.length!==1||!verifyUpdateExecutionResult(action,matches[0]).ok)return unknown;
        const actual=matches[0];
        input.state.update({last_event:lastEventStateFromCalendarEvent(actual)});
        const warning = await synchronizeCalendarWrite({ action, data: actual, state: input.state, seedStore: input.seedStore, wechatReminderStore: input.wechatReminderStore, now: input.now, timezone: input.timezone, presentation: input.presentation, defaultLeads: input.defaultWechatReminderLeadMinutes || DEFAULT_WECHAT_REMINDER_LEAD_MINUTES });
        const prefix=receiptPrefix(expected.eventId);
        input.state.update({pending_resolution:undefined,turn_receipts:input.state.snapshot().turn_receipts?.map(receipt=>receipt.id.startsWith(prefix)&&receipt.status!=='complete'?{...receipt,status:'complete' as const,completedCount:1}:receipt)});
        try{await input.saveInteractionState?.();}catch{console.warn('已核对的时间调整进度未获保存确认。');}
        const reply = input.presentation === 'wechat'
            ? `我查到“${actual.title}”的修改已完成（${actual.start}—${actual.end}），没有重复提交。${warning}`
            : `我查到“${actual.title}”已调整为${actual.start}—${actual.end}，没有再次修改。${warning}`;
        return { ok: true, reply, ...(warning ? { postWriteWarning: warning } : {}) };
    }
    catch {
        return unknown;
    }
}
// 编号只使用摘要，既关联实际对象，也不把供应商编号写进公开回执标签。
function receiptPrefix(eventId:string):string{return 'update-recovery:'+messageKey(eventId)+':';}
// 消息摘要与原有创建及组合回执采用相同算法。
function messageKey(value:string):string{return createHash('sha256').update(value).digest('hex');}
