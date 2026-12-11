// 追问必须保留模型识别的待约会面，不能因同时缺日期和时间就强改成待办。
import {describe,it,expect} from 'vitest';
import {createControlledShadowRoute} from '../src/agent-api/controlled-shadow-route.js';
import {createShortTermStateStore} from '../src/state/index.js';
import {createMemorySeedLiteStore} from '../src/seed-lite/index.js';
import type {CalendarAdapter} from '../src/calendar/action-executor.js';

// 使用纯内存依赖复现明确会面缺时间，任何日历写入都会直接失败。
function environment(){
 const state=createShortTermStateStore(),seeds=createMemorySeedLiteStore();
 const calendar:CalendarAdapter={listEvents:async()=>({ok:true,data:[]}),createEvent:async()=>{throw Error('不允许创建');},updateEvent:async()=>{throw Error('不允许修改');},deleteEvent:async()=>{throw Error('不允许删除');}};
 return {state,seeds,calendar};
}
describe('模型追问意图保留',()=>{
 for(const [title,location,notes] of [['项目同步','腾讯会议','会议号123 456 789'],['合成评审','合成A楼','带材料'],['合成复盘','电话','参会人：甲乙']]){
  it(title+'同时缺日期和时刻仍保留完整草稿',async()=>{
   const e=environment();const route=createControlledShadowRoute({expectedSecret:'test',state:e.state,seedStore:e.seeds,calendar:e.calendar,now:'2026-11-03T08:00:00+08:00',decisionClient:{decide:async()=>({type:'clarify',question:'这个日程是哪天几点？',missing:['date','startTime'],createDraft:{title,location,notes}})}});
   const r=await route({secret:'test',text:'请记录这场会，时间还待定。'});
   expect(r.actionType).toBe('clarify');expect(r.reply).toContain('几点');expect(await e.seeds.list()).toHaveLength(0);
   expect(e.state.snapshot().pending_clarification?.createDraft).toEqual({title,location,notes});
  });
 }
});
