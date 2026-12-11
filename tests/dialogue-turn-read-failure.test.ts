// 回复补查失败只影响当前解释，不能丢掉原事项或暴露服务异常。
import {it,expect} from 'vitest';
import {completeDialogueTurn} from '../src/agent-api/dialogue-turn.js';
import {observeConversationCalendar} from '../src/agent-api/conversation-calendar.js';
import {createShortTermStateStore} from '../src/state/index.js';
for(const text of ['那天会不会太赶','上面的安排有没有空档','接着看看那周怎么排'])for(const knownRange of [true,false])it(`${text}：${knownRange?'沿用范围':'按需补查'}异常仍保留事项`,async()=>{
 const state=createShortTermStateStore({pending_clarification:{missing:['startTime'],question:'几点开始',createDraft:{title:'客户沟通',date:'2026-11-02'}},...(knownRange?{conversation_context:{turns:[],pending:[],discussion:{range:{startDate:'2026-11-02',endDate:'2026-11-08'},activeEventIds:[],historical:true}}}:{} )} as any);
 const observed=observeConversationCalendar({listEvents:async()=>{throw Error('private provider failure');}} as any,{purpose:()=> 'answer'});
 const result=await completeDialogueTurn({text,state,calendar:observed.calendar,now:'2026-10-30T08:00:00+08:00',decisionClient:{decide:async()=>({type:'conversation_reply',kind:'discuss'}),replyToTurn:async()=>({ok:true,reply:'核对中',readRequest:{date:'2026-11-02'}})}} as any,{ok:true,reply:'暂时无法完成安排分析。',actionType:'conversation_reply',requestId:'read-failure'},{action:{type:'conversation_reply',kind:'discuss'}},observed);
 expect(result.reply).toContain('读到');expect(result.reply).not.toContain('private');expect(state.snapshot().pending_clarification?.createDraft?.title).toBe('客户沟通');expect(observed.queries()[0]).toMatchObject({ok:false,complete:false});
});
for(const title of ['早会','客户沟通','复盘'])it(`补读${title}成功后生成失败仍显示最新事实`,async()=>{
 const state=createShortTermStateStore();let calls=0;
 const observed=observeConversationCalendar({listEvents:async()=>({ok:true,data:[{id:'read-back',title,start:'2026-11-02 09:30',end:'2026-11-02 10:30'}]})} as any,{purpose:()=> 'answer'});
 const result=await completeDialogueTurn({text:'那天有什么安排',state,calendar:observed.calendar,now:'2026-10-30T08:00:00+08:00',decisionClient:{replyToTurn:async()=>++calls===1?{ok:true,reply:'核对中',readRequest:{date:'2026-11-02'}}:{ok:false}}} as any,{ok:true,reply:'你想继续核对哪一项',actionType:'conversation_reply',requestId:'fresh-read'},{action:{type:'conversation_reply',kind:'discuss'}},observed);
 expect(calls).toBe(2);expect(result.reply).toContain(title);expect(result.reply).toContain('09:30');expect(result.reply).not.toContain('继续核对哪一项');
});
