// 使用隔离日历回执检查备注、地点、标题和起止的可见反馈，不调用真实服务。
import {it,expect} from 'vitest';
import {observeConversationCalendar} from '../src/agent-api/conversation-calendar.js';
import {renderDialogueFacts} from '../src/dialogue/reply-render.js';
import {formatCalendarEventDetail} from '../src/reply/event-format.js';
import type {DialogueReplyInput} from '../src/dialogue/reply-types.js';
import type {CalendarAdapter} from '../src/calendar/action-executor.js';
import type {FeishuCalendarEvent} from '../src/calendar/feishu/types.js';
// 由实际读取与供应商返回组装回复，不直接伪造修改事实。
async function fixture(patch:Record<string,unknown>,returned?:Partial<FeishuCalendarEvent>,fail=false){
 const before:FeishuCalendarEvent={id:'e',title:'项目沟通',start:'2026-11-04 10:00',end:'2026-11-04 10:30',location:'A楼',notes:'原备注'};
 const after={...before,...patch,...returned};
 const calendar:CalendarAdapter={async listEvents(){return {ok:true,data:[before]};},async createEvent(){throw Error('不得创建');},async deleteEvent(){throw Error('不得删除');},async updateEvent(){return fail?{ok:false,code:'api_error',message:'结果待核对'}:{ok:true,data:after};}};
 const observer=observeConversationCalendar(calendar);await observer.calendar.listEvents({date:'2026-11-04'});await observer.calendar.updateEvent({eventId:'e',patch});
 const reply='已修改日程：\n'+formatCalendarEventDetail(after);
 const data:DialogueReplyInput={request:'修改这件事',now:'2026-11-03T08:00:00+08:00',timezone:'Asia/Shanghai',actionTypes:['update_event'],operations:[{id:'op',type:'update_event',ok:!fail,calendarChanged:!fail,reply:fail?'结果待核对':reply}],events:observer.facts(),writes:observer.writes(),queries:[],todos:[],state:{},fallbackReply:reply};
 return {observer,data,reply:renderDialogueFacts(data)};
}
it.each(['带电脑','改为提前准备材料','需要合同原件'])('回复实际备注内容：%s',async notes=>{const r=await fixture({notes});expect(r.reply).toContain('备注改为：'+notes);expect(r.observer.writes()[0].changedFields).toEqual({notes});});
it.each(['B楼302','线上会议室','客户办公室'])('回复实际地点：%s',async location=>{expect((await fixture({location})).reply).toContain('地点改为“'+location+'”');});
it.each(['notes','location'] as const)('空串清除%s有实际返回依据',async field=>{const r=await fixture({[field]:''});expect(r.reply).toContain(field==='notes'?'已清除备注':'已清除地点');});
it('缺少供应商空字段回执时不宣称已清除',async()=>{const r=await fixture({notes:''},{notes:undefined});expect(r.reply).not.toContain('已清除备注');expect(r.observer.writes()[0].changedFields).toEqual({});});
it('供应商没有应用备注时不复述参数为成功',async()=>{const r=await fixture({notes:'新备注'},{notes:'原备注'});expect(r.observer.writes()[0].changedFields).toEqual({});expect(r.reply).not.toContain('新备注');});
it('提醒没有返回事实时不推断登记成功',async()=>{const r=await fixture({reminderMinutes:10});expect(r.observer.writes()[0].changedFields).toEqual({});expect(r.reply).not.toContain('10分钟');});
it('改时间仍展示最终起止及备注',async()=>{const r=await fixture({startTime:'11:00',endTime:'11:30',notes:'带电脑'},{start:'2026-11-04 11:00',end:'2026-11-04 11:30'});expect(r.reply).toContain('11:00');expect(r.reply).toContain('11:30');expect(r.reply).toContain('带电脑');});
it('标题修改直述新标题',async()=>{const r=await fixture({title:'报价复盘'});expect(r.reply).toContain('标题改为“报价复盘”');});
it('失败不生成成功字段，原警告保留',async()=>{const r=await fixture({notes:'新备注'},undefined,true);r.data.operations[0].warnings=['提醒登记未完成。'];expect(renderDialogueFacts(r.data)).toContain('结果待核对');expect(renderDialogueFacts(r.data)).toContain('提醒登记未完成');expect(r.observer.writes()[0].changedFields).toBeUndefined();});
