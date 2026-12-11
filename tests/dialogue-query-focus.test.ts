// 讨论的当前日期焦点经过工具及内部合同保留；简短应答不读取旧讨论的日历。
import {describe,it,expect,vi} from 'vitest';
import {validateToolCall} from '../src/tool-contract/validator.js';
import {toolCallToCalendarAction} from '../src/tool-contract/adapter.js';
import {normalizeDecision} from '../src/contract/index.js';
import {normalizeConversationReply} from '../src/dialogue/contracts.js';
import {completeDialogueTurn} from '../src/agent-api/dialogue-turn.js';
import {observeConversationCalendar} from '../src/agent-api/conversation-calendar.js';
import {createShortTermStateStore} from '../src/state/index.js';

describe('讨论日期焦点共用合同',()=>{
 it.each([
  {date:'2026-11-05'},
  {date:'2026-11-04'},
  {range:{startDate:'2026-11-05',endDate:'2026-11-06'}},
  {range:{startDate:'2026-11-04',endDate:'2026-12-04'}},
 ])('合法本轮焦点贯通工具到内部动作：%j',query=>{
  const result=validateToolCall({toolName:'assistant.reply',arguments:{kind:'discuss',query}});
  expect(result.ok).toBe(true);if(!result.ok)throw Error('合法日期不应被拒绝');
  const action=toolCallToCalendarAction(result.call);
  expect(action).toEqual({type:'conversation_reply',kind:'discuss',query});
  expect(normalizeDecision(action)).toEqual({ok:true,action});
 });
 it.each([
  {date:'2026-02-30'},
  {range:{startDate:'2026-11-06',endDate:'2026-11-05'}},
  {range:{startDate:'2026-11-04',endDate:'2026-12-05'}},
  {date:'2026-11-05',range:{startDate:'2026-11-05',endDate:'2026-11-06'}},
  {date:'2026-11-05',toolName:'calendar.create_event'},
  {range:{startDate:'2026-11-05',endDate:'2026-11-06',eventId:'伪造写入目标'}},
  {range:{startDate:'2026-11-05'}},
  {},null,'明天',
 ])('拒绝非法、越界或夹带写入的焦点：%j',query=>{
  expect(validateToolCall({toolName:'assistant.reply',arguments:{kind:'discuss',query}}).ok).toBe(false);
  expect(normalizeDecision({type:'conversation_reply',kind:'discuss',query}).ok).toBe(false);
 });
 it('无新焦点讨论继续保留既有动作形态',()=>{
  expect(normalizeConversationReply({kind:'discuss'})).toEqual({type:'conversation_reply',kind:'discuss'});
  expect(validateToolCall({toolName:'assistant.reply',arguments:{kind:'discuss'}})).toMatchObject({ok:true,call:{arguments:{kind:'discuss'}}});
 });
 it.each([{date:'2026-11-05'},{range:{startDate:'2026-11-05',endDate:'2026-11-06'}},null])('简短应答不能携带读取焦点：%j',query=>{
  expect(validateToolCall({toolName:'assistant.reply',arguments:{kind:'acknowledge',query}}).ok).toBe(false);
  expect(normalizeDecision({type:'conversation_reply',kind:'acknowledge',query}).ok).toBe(false);
 });
 it('讨论工具拒绝未知顶层参数，不丢掉参数后假装接受',()=>{
  expect(validateToolCall({toolName:'assistant.reply',arguments:{kind:'discuss',query:{date:'2026-11-05'},event:{title:'不可写'}}}).ok).toBe(false);
 });
 it('有效简短应答不会读取旧日期、调用回复模型或写日历',async()=>{
  const calendar:any={listEvents:vi.fn(async()=>({ok:true,data:[]})),createEvent:vi.fn(),updateEvent:vi.fn(),deleteEvent:vi.fn()};
  const state=createShortTermStateStore({conversation_context:{version:1,turns:[],pending:[],partial:false,discussion:{historical:true,range:{startDate:'2026-11-06',endDate:'2026-11-06'},activeEventIds:[]}}});
  const replyToTurn=vi.fn(async()=>({ok:true as const,reply:'不应调用'}));
  const result=await completeDialogueTurn({text:'好的，先不确认。',state,calendar,now:'2026-11-03T08:00:00+08:00',decisionClient:{decide:vi.fn(),replyToTurn}},
   {ok:true,reply:'好。',actionType:'conversation_reply',requestId:'ack-focus'},
   {action:{type:'conversation_reply',kind:'acknowledge'}},observeConversationCalendar(calendar));
  expect(result.reply).toBe('好。');expect(calendar.listEvents).not.toHaveBeenCalled();expect(replyToTurn).not.toHaveBeenCalled();
  for(const write of [calendar.createEvent,calendar.updateEvent,calendar.deleteEvent])expect(write).not.toHaveBeenCalled();
 });
});
