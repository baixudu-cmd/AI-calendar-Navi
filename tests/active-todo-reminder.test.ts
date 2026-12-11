// 普通待办补时经真实工具合同进入服务；只使用脚本化模型、临时会话和内存日历，不访问外部服务。
import {describe,it,expect} from 'vitest';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {handleCalendarAgentRequest} from '../src/agent-api/index.js';
import {createModelDecisionClient} from '../src/decision/model/client.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {createFileInteractionState} from '../src/state/file-store.js';
import {createActiveTodo,activeTodoForDecision,normalizeActiveTodo} from '../src/state/active-todo.js';
import {createMemorySeedLiteStore,type SeedLiteItem} from '../src/seed-lite/index.js';
import {createMemoryWechatReminderStore} from '../src/wechat-reminder/index.js';

const now='2026-11-03T08:00:00+08:00',day='2026-11-04';
const title='催一下合成峰禾的1011具体份额';

// 内存提供商补齐默认结束时间，区分调用次数与真正成功的写入。
function fixture(initial:SeedLiteItem[]=[]){
  let state=createShortTermStateStore(),save:()=>Promise<void>=async()=>{},requestId=0,createCalls=0;
  const seedStore=createMemorySeedLiteStore(initial),reminders=createMemoryWechatReminderStore(),events:any[]=[],drafts:any[]=[],payloads:any[]=[];
  const controls={failCreate:false};
  const calendar={
    async listEvents(q:any){return {ok:true as const,data:structuredClone(events.filter(e=>q.date?e.start.startsWith(q.date):!q.range||e.start.slice(0,10)>=q.range.startDate&&e.start.slice(0,10)<=q.range.endDate))};},
    async createEvent(draft:any){createCalls++;drafts.push(structuredClone(draft));if(controls.failCreate)return {ok:false as const,code:'api_error' as const,message:'合成写入拒绝'};const end=draft.endTime?`${draft.endDate||draft.date} ${draft.endTime}`:new Date(Date.parse(`${draft.date}T${draft.startTime}:00Z`)+3_600_000).toISOString().slice(0,16).replace('T',' ');const e={id:'created-'+createCalls,title:draft.title,start:`${draft.date} ${draft.startTime}`,end,...(draft.recurrence?{recurrence:'FREQ=DAILY;INTERVAL=1'}:{})};events.push(e);return {ok:true as const,data:structuredClone(e)};},
    async updateEvent(){throw Error('本组不允许修改日历');},async deleteEvent(){throw Error('本组不允许删除日历');},
  };
  // 每轮仍让生产模型适配器校验工具与原文证据，不直接绕到执行函数。
  async function turn(text:string,call:unknown){
    const client=createModelDecisionClient({model:'scripted-only',transport:async request=>{payloads.push(JSON.parse(request.messages[1].content));return {content:JSON.stringify(call)};}});
    return handleCalendarAgentRequest({text,requestId:'todo-'+(++requestId),messageId:'todo-'+requestId,now,timezone:'Asia/Shanghai',state,seedStore,calendar,wechatReminderStore:reminders,saveInteractionState:save,decisionClient:{decide:client.decide}});
  }
  // 重启重读真实临时JSON文件；不从生产目录读取任何状态。
  async function restart(){const path=join(await mkdtemp(join(tmpdir(),'navi-active-todo-')),'state.json');const persistent=await createFileInteractionState(path,{now:()=>Date.parse(now)});persistent.state.update(state.snapshot());await persistent.save();const reopened=await createFileInteractionState(path,{now:()=>Date.parse(now)});state=reopened.state;save=reopened.save;}
  return {get state(){return state;},get createCalls(){return createCalls;},seedStore,reminders,events,drafts,payloads,controls,turn,restart};
}

// 先保存普通待办，取得真实编号；提醒时间尚未存在。
async function capture(f:ReturnType<typeof fixture>,name=title){
  const result=await f.turn('明天 '+name,{toolName:'assistant.remember_todo',arguments:{title:name,date:day,autoSchedule:false}});
  expect(result).toMatchObject({ok:true,actionType:'seed_lite'});const item=(await f.seedStore.list()).find(i=>i.title===name)!;expect(item.reminderAt).toBeUndefined();return item;
}
// 到点提醒沿用真实来源标题与编号，时间证据只由本轮原文提供。
function reminder(item:SeedLiteItem,startTime='10:00',extra:string[]=[]){return {toolName:'calendar.create_reminder',arguments:{title:item.title,date:day,startTime,sourceIds:[item.seedId,...extra]}};}
// 成功必须完成正确来源并注册真正到点提醒，不能只检查回复。
async function expectReminder(f:ReturnType<typeof fixture>,item:SeedLiteItem,start='10:00'){
  expect(f.createCalls).toBe(1);expect(f.events).toMatchObject([{title:item.title,start:`${day} ${start}`}]);expect(f.drafts[0]).toMatchObject({title:item.title,sourceIds:[item.seedId],reminderAtStart:true});expect(await f.seedStore.list()).not.toContainEqual(expect.objectContaining({seedId:item.seedId}));
  expect(await f.reminders.list()).toMatchObject([{eventId:f.events[0].id,title:item.title,start:`${day} ${start}`,leadMinutes:0,leadSource:'at_start',status:'pending'}]);expect(f.state.snapshot().active_todo).toBeUndefined();
}

describe('普通待办第一次补明确时刻',()=>{
  it.each(['明天的10点吧','那就明天上午10点提醒我','明天十点钟提醒我'])('保留原题与真实来源：%s',async text=>{
    const f=fixture(),item=await capture(f);expect(f.state.snapshot().active_todo).toMatchObject({seedId:item.seedId,title,targetDate:day});
    const result=await f.turn(text,reminder(item));expect(result.ok).toBe(true);expect(f.payloads.at(-1).state.active_todo).toMatchObject({seedId:item.seedId,title});await expectReminder(f,item);
  });
  it.each(['query','restart'])('经过%s仍能给同一事项补时',async kind=>{
    const f=fixture(),item=await capture(f);if(kind==='query')await f.turn('查一下明天日历',{toolName:'calendar.list_events',arguments:{date:day}});else await f.restart();
    expect((await f.turn('明天的10点吧',reminder(item))).ok).toBe(true);await expectReminder(f,item);
  });
  it('多个活跃候选不猜最后新增项，短句不能写入',async()=>{
    const f=fixture();await f.turn('明天记两件待办：核对合成清单、给合成客户补资料，先不排时间',{toolName:'assistant.compose_turn',arguments:{steps:[{toolName:'assistant.remember_todo',arguments:{title:'核对合成清单',date:day,autoSchedule:false}},{toolName:'assistant.remember_todo',arguments:{title:'给合成客户补资料',date:day,autoSchedule:false}}]}});
    const [first,second]=await f.seedStore.list();expect(first).toBeDefined();expect(second).toBeDefined();
    const result=await f.turn('那个10点吧',reminder(second));expect(result.ok).toBe(false);expect(f.payloads.at(-1).state.active_todo).toBeUndefined();expect(f.createCalls).toBe(0);expect((await f.seedStore.list()).map(i=>i.seedId)).toEqual([first.seedId,second.seedId]);expect(await f.reminders.list()).toEqual([]);
  });
  it('旧收件箱有三项时仍能给刚保存的单项补时，只完成该来源',async()=>{
    const old=[1,2,3].map(n=>({seedId:'seed_old_'+n,title:'旧合成事项'+n,sourceText:'先前的不同事项'+n,createdAt:'2026-11-02T08:00:00+08:00'}));
    const f=fixture(old),item=await capture(f);expect((await f.turn('明天的10点吧',reminder(item))).ok).toBe(true);
    expect(f.createCalls).toBe(1);expect(f.events[0]).toMatchObject({title,start:day+' 10:00'});expect(f.drafts[0].sourceIds).toEqual([item.seedId]);expect(await f.seedStore.list()).toEqual(old);expect(await f.reminders.list()).toMatchObject([{eventId:f.events[0].id,leadMinutes:0,leadSource:'at_start'}]);
  });
  it.each(['核对合成峰禾1011最终份额','给合成客户确认PS份额','跟进合成乙项目材料'])('明确改名后沿用最新标题：%s',async renamed=>{
    const f=fixture(),original=await capture(f);await f.turn('把这条待办改成'+renamed,{toolName:'assistant.manage_todos',arguments:{operation:'update',target:{seedId:original.seedId},patch:{title:renamed}}});
    const item=(await f.seedStore.list())[0];expect(item.seedId).toBe(original.seedId);expect((await f.turn('明天上午10点',reminder(item))).ok).toBe(true);await expectReminder(f,item);
  });
  it('后续已创建另一日程时不把裸时刻套回旧待办',async()=>{
    const f=fixture(),item=await capture(f);await f.turn('明天14:00到15:00和合成客户开会',{toolName:'calendar.create_event',arguments:{title:'合成客户会',date:day,startTime:'14:00',endTime:'15:00',startTimeEvidence:'14:00'}});
    expect((await f.turn('改成10点吧',reminder(item))).ok).toBe(false);expect(f.payloads.at(-1).state.active_todo).toBeUndefined();expect(f.createCalls).toBe(1);expect((await f.seedStore.list())[0].seedId).toBe(item.seedId);
  });
  it.each(['memory','restart'])('旧状态没有anchor但有其他旧待办时，通过最近单项原文无损续接：%s',async mode=>{
    const old=[1,2,3].map(n=>({seedId:'seed_previous_'+n,title:'既存合成待办'+n,sourceText:'旧的不同原文'+n,createdAt:'2026-11-02T08:00:00+08:00'}));
    const f=fixture(old),item=await capture(f);f.state.update({active_todo:undefined});if(mode==='restart')await f.restart();
    expect((await f.turn('明天的10点吧',reminder(item))).ok).toBe(true);expect(f.payloads.at(-1).state.active_todo).toMatchObject({seedId:item.seedId,title});expect(f.createCalls).toBe(1);expect(f.events[0]).toMatchObject({title,start:day+' 10:00'});expect(await f.seedStore.list()).toEqual(old);expect(await f.reminders.list()).toMatchObject([{leadMinutes:0,leadSource:'at_start'}]);
  });
  it('旧状态最近原文匹配两个真实来源时不能回填默认候选',async()=>{
    const f=fixture(),item=await capture(f);await f.seedStore.add({title:'同句另一件合成事项',sourceText:item.sourceText,createdAt:item.createdAt,targetDate:day});f.state.update({active_todo:undefined});
    expect((await f.turn('明天的10点吧',reminder(item))).ok).toBe(false);expect(f.payloads.at(-1).state.active_todo).toBeUndefined();expect(f.createCalls).toBe(0);expect(await f.seedStore.list()).toHaveLength(2);
  });
});

describe('来源和本轮证据保持独立',()=>{
  it.each([
    {label:'明确选择重复提醒，允许去掉时间包装',sourceTitle:'每天早上8点吃药',eventTitle:'吃药',recurring:true,startTime:'08:00',ok:true},
    {label:'相近专名不能替换',sourceTitle:'每天早上8点给岚屿峰发材料',eventTitle:'给岚宇峰发材料',recurring:true,startTime:'08:00',ok:false},
    {label:'普通待办原标题仍受保护',sourceTitle:'每天早上8点吃药',eventTitle:'吃药',recurring:false,startTime:'08:00',ok:false},
    {label:'去包装不能夹带未经说明的新时刻',sourceTitle:'每天早上8点吃药',eventTitle:'吃药',recurring:true,startTime:'09:00',ok:false},
  ])('重复标题兼容：$label',async c=>{
    const item={seedId:'seed_wrapped',title:c.sourceTitle,sourceText:'以后'+c.sourceTitle},f=fixture([item]);
    const call={toolName:c.recurring?'calendar.create_recurring_event':'calendar.create_reminder',arguments:{title:c.eventTitle,date:day,startTime:c.startTime,startTimeEvidence:c.startTime,sourceIds:[item.seedId],...(c.recurring?{recurrence:{frequency:'daily',interval:1},reminderAtStart:true}:{})}};
    const result=await f.turn('把'+c.sourceTitle+'转成日程提醒',call);expect(result.ok).toBe(c.ok);expect(f.createCalls).toBe(c.ok?1:0);
    if(c.ok){expect(f.events[0]).toMatchObject({title:c.eventTitle,start:day+' '+c.startTime});expect(f.drafts[0]).toMatchObject({title:c.eventTitle,sourceIds:[item.seedId],recurrence:{frequency:'daily',interval:1},reminderAtStart:true});expect(await f.seedStore.list()).toEqual([]);const jobs=await f.reminders.list();expect(jobs.length).toBeGreaterThan(0);expect(jobs.every(j=>j.eventId===f.events[0].id&&j.leadMinutes===0&&j.leadSource==='at_start')).toBe(true);}
    else {expect(await f.seedStore.list()).toEqual([item]);expect(await f.reminders.list()).toEqual([]);}
  });
  it.each(['shelved','completed','invented'])('不能用%s来源创建或清掉其他事项',async kind=>{
    const f=fixture(),item=await capture(f);if(kind==='shelved')await f.seedStore.update([item.seedId],{status:'shelved'});if(kind==='completed')await f.seedStore.complete([item.seedId]);const input=kind==='invented'?{...item,seedId:'seed_forged'}:item;
    expect((await f.turn('明天10点提醒我'+title,reminder(input))).ok).toBe(false);expect(f.createCalls).toBe(0);expect(await f.reminders.list()).toEqual([]);if(kind==='invented')expect((await f.seedStore.list())[0].seedId).toBe(item.seedId);
  });
  it('sourceIds中混入另一个伪造seed也必须拒绝',async()=>{
    const f=fixture(),item=await capture(f);expect((await f.turn('明天10点提醒我'+title,reminder(item,'10:00',['seed_forged']))).ok).toBe(false);expect(f.createCalls).toBe(0);expect((await f.seedStore.list())[0].seedId).toBe(item.seedId);
  });
  it('旧提醒时刻可以被本轮明确新时刻覆盖，不预先偷偷改收件箱设置',async()=>{
    const f=fixture(),item=await capture(f);await f.seedStore.update([item.seedId],{reminderAt:day+' 09:00'});
    f.controls.failCreate=true;expect((await f.turn('明天改到10点提醒我'+title,reminder(item))).ok).toBe(false);expect((await f.seedStore.list())[0].reminderAt).toBe(day+' 09:00');expect(await f.reminders.list()).toEqual([]);
  });
  it('新明确时刻创建成功后才完成原来源',async()=>{
    const f=fixture(),item=await capture(f);await f.seedStore.update([item.seedId],{reminderAt:day+' 09:00'});expect((await f.turn('明天改到10点提醒我'+title,reminder(item))).ok).toBe(true);await expectReminder(f,item);
  });
  it('用户没有新时刻时只能严格沿用旧reminderAt',async()=>{
    const f=fixture(),item=await capture(f);await f.seedStore.update([item.seedId],{reminderAt:day+' 09:00'});
    expect((await f.turn('把这条待办转为真正提醒',reminder(item))).ok).toBe(false);expect(f.createCalls).toBe(0);
    expect((await f.turn('就按保存的时间设提醒',reminder(item,'09:00'))).ok).toBe(true);await expectReminder(f,item,'09:00');
  });
  it('不能借本轮11点伪造10点证据，也不能用时刻短句替换原题',async()=>{
    const f=fixture(),item=await capture(f);expect((await f.turn('明天11点吧',reminder(item))).ok).toBe(false);
    const call=reminder(item);call.arguments.title='明天10点吧';expect((await f.turn('明天10点吧',call)).ok).toBe(false);expect(f.createCalls).toBe(0);expect((await f.seedStore.list())[0].title).toBe(title);
  });
  it('创建失败保留对应来源、其他待办及其他提醒',async()=>{
    const f=fixture(),item=await capture(f),other=await f.seedStore.add({title:'其他合成事项',targetDate:day});const job={jobId:'existing',eventId:'other-event',title:'其他提醒',start:day+' 08:00',leadMinutes:0,leadSource:'at_start' as const,dueAt:day+'T08:00:00+08:00',status:'pending' as const};await f.reminders.addMany([job]);f.controls.failCreate=true;
    expect((await f.turn('明天10点提醒我'+title,reminder(item))).ok).toBe(false);expect(f.createCalls).toBe(1);expect(f.events).toEqual([]);expect((await f.seedStore.list()).map(i=>i.seedId)).toEqual([item.seedId,other.seedId]);expect(await f.reminders.list()).toEqual([job]);
  });
  it('锚点恢复只保留白名单，过期或真实来源移除后不提供候选',async()=>{
    const f=fixture(),item=await capture(f);const anchor=createActiveTodo(item,{},now);expect(normalizeActiveTodo({...anchor,token:'secret'})).toEqual(anchor);expect(activeTodoForDecision({active_todo:anchor,seed_items:[item]},'2026-11-05T08:00:00+08:00')).toBeUndefined();expect(activeTodoForDecision({active_todo:anchor,seed_items:[]},now)).toBeUndefined();
  });
});
