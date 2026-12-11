// 待办成功回执只核对内存中实际保存的字段，不调用模型或真实日历。
import {describe,it,expect} from 'vitest';
import {formatSeedCaptureReply,executeTodoInboxAction} from '../src/agent-api/todo-inbox.js';
import {handleCalendarAgentRequest} from '../src/agent-api/index.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {createMemorySeedLiteStore,type SeedLiteItem} from '../src/seed-lite/index.js';

// 固定业务决策只执行一次；所有日历写入都立即失败，防止测试误用外部能力。
async function capture(title:string,fields:Record<string,unknown>={},existing:SeedLiteItem[]=[]){
  const seedStore=createMemorySeedLiteStore(existing),state=createShortTermStateStore();let decisions=0,reads=0,writes=0;
  const result=await handleCalendarAgentRequest({text:'先记下'+title,requestId:'capture-test',now:'2026-10-31T08:00:00+08:00',state,seedStore,decisionClient:{decide:async()=>{decisions++;return {type:'remember_todo',title,autoSchedule:false,...fields};}},calendar:{listEvents:async()=>{reads++;return {ok:true,data:[]};},createEvent:async()=>{writes++;throw Error('禁止创建');},updateEvent:async()=>{writes++;throw Error('禁止修改');},deleteEvent:async()=>{writes++;throw Error('禁止删除');}}});
  return {result,items:await seedStore.list(),state:state.snapshot(),decisions,reads,writes};
}
describe('待办新增的简短回执',()=>{
  it.each(['整理路演材料','买电池','约客户沟通'])('新增%s不附固定教程，也不写日历',async title=>{const out=await capture(title);expect(out.result).toMatchObject({ok:true,actionType:'seed_lite'});expect(out.result.reply).toBe(`已记下待办：${title}。`);expect(out.result.reply).not.toMatch(/之后可以说|早晚报|已新增日程/);expect(out.items).toHaveLength(1);expect(out.items[0].title).toBe(title);expect([out.decisions,out.reads,out.writes]).toEqual([1,0,0]);});
  it('实际保存的日期、用时、截止、优先级和拆分条件都进入回执',async()=>{const fields={date:'2026-11-02',durationMinutes:90,durationEstimated:false,deadline:'2026-11-03',priority:1,preferredWindow:'afternoon',splitAllowed:true,minBlockMinutes:30};const out=await capture('准备材料',fields);const {date,...saved}=fields;expect(out.items[0]).toMatchObject({targetDate:date,...saved});const reply=out.result.reply;for(const text of ['2026年11月2日','下午','90分钟','2026年11月3日','优先处理','可拆开','每段至少30分钟'])expect(reply).toContain(text);expect(reply).not.toContain('预计');expect(out.writes).toBe(0);});
  it('估算用时和不能拆分的限制按保存字段说明',async()=>{const out=await capture('读材料',{durationMinutes:120,durationEstimated:true,priority:3,splitAllowed:false});expect(out.result.reply).toContain('预计120分钟');expect(out.result.reply).toContain('低优先级');expect(out.result.reply).toContain('一次做完');expect(out.items[0]).toMatchObject({durationMinutes:120,durationEstimated:true,priority:3,splitAllowed:false});});
  it('同名事项返回已保存的约束，不用本轮未生效的新值冒充保存成功',async()=>{const out=await capture('读材料',{durationMinutes:120},[{seedId:'seed-existing',title:'读材料',durationMinutes:45,deadline:'2026-11-02'}]);expect(out.items).toHaveLength(1);expect(out.result.reply).toContain('45分钟');expect(out.result.reply).not.toContain('120分钟');expect(out.result.reply).toContain('2026年11月2日');});
  it('旧字符串调用仍可使用简短待办回执',()=>{expect(formatSeedCaptureReply('整理材料')).toBe('已记下待办：整理材料。');});
  it('单次提醒时间只说明已记录，不声称已创建日历或通知送达',()=>{const reply=formatSeedCaptureReply({seedId:'seed',title:'交材料',reminderAt:'2026-11-02 09:30'} as any);expect(reply).toContain('2026-11-02 09:30');expect(reply).toContain('提醒时间');expect(reply).toContain('尚未创建日历日程');expect(reply).not.toMatch(/会提醒|通知已送达|已新增日程/);});
  it('重复提醒保留间隔和次数，不把每两天误写成每天',()=>{const reply=formatSeedCaptureReply({seedId:'seed',title:'喝水',targetDate:'2026-11-02',startTime:'09:00',reminderAtStart:true,recurrence:{frequency:'daily',interval:2,count:5}} as any);expect(reply).toContain('每2天');expect(reply).toContain('09:00');expect(reply).toContain('共5次');expect(reply).not.toContain('每天');});
  it('每周多个时刻保留星期与重复次数',()=>{const reply=formatSeedCaptureReply({title:'复习',startTime:'20:00',reminderAtStart:true,recurrence:{frequency:'weekly',byWeekday:['MO','WE'],interval:2,count:6}});expect(reply).toContain('每2周的周一、周三 20:00，共6次');expect(reply).toContain('尚未创建日历日程');});
  it('不能拆分时不附上已经不适用的分段要求',()=>{const item={title:'读材料',durationMinutes:90,splitAllowed:false,minBlockMinutes:30};const reply=formatSeedCaptureReply(item);expect(reply).toContain('一次做完');expect(reply).not.toContain('每段');expect(item.minBlockMinutes).toBe(30);});
});

describe('待办操作成功只确认结果',()=>{
  it.each([
    {operation:'shelve',label:'搁置'},
    {operation:'restore',label:'恢复'},
    {operation:'update',patch:{targetDate:'2026-11-05'},label:'改日期'},
    {operation:'update',patch:{reminderAt:'2026-11-05 14:00'},label:'改提醒'},
    {operation:'update',patch:{clearReminder:true},label:'关闭提醒'},
    {operation:'complete',label:'完成'},
    {operation:'delete',label:'取消'},
  ])('$label成功保留事实，不附教程',async ({operation,patch})=>{
    const original={seedId:'seed-one',title:'整理材料',targetDate:'2026-11-03',durationMinutes:90,reminderAt:'2026-11-02 09:00',...(operation==='restore'?{status:'shelved' as const}:{})};
    const seedStore=createMemorySeedLiteStore([original,{seedId:'seed-two',title:'订票'}]);
    const state=createShortTermStateStore();
    const result=await executeTodoInboxAction({type:'manage_todos',operation,target:{seedId:'seed-one'},...(patch?{patch}:{})} as any,seedStore,state);
    expect(result.ok).toBe(true);expect(result.reply).toContain('整理材料');expect(result.reply).not.toMatch(/之后可以说|可以说|继续处理|帮我安排|早晚报/);
    const items=await seedStore.list(),item=items.find(value=>value.seedId==='seed-one');
    if(operation==='complete'||operation==='delete'){expect(item).toBeUndefined();expect(result.reply).toContain('还有 1 件待推进');}
    else {
      expect(item).toMatchObject({title:'整理材料',durationMinutes:90});
      if(operation==='shelve')expect(item?.status).toBe('shelved');
      if(operation==='restore')expect(item?.status).toBeUndefined();
      if(patch&&'targetDate' in patch){expect(item?.targetDate).toBe(patch.targetDate);expect(result.reply).toContain(patch.targetDate!);}
      if(patch&&'reminderAt' in patch){expect(item?.reminderAt).toBe(patch.reminderAt);expect(result.reply).toContain(patch.reminderAt!);}
      if(patch&&'clearReminder' in patch){expect(item?.reminderAt).toBeUndefined();expect(result.reply).toContain('事项还在待推进');}
    }
    expect(items.find(value=>value.seedId==='seed-two')?.title).toBe('订票');
  });
});
