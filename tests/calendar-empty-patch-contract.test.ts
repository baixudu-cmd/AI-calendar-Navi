// 清空字段必须穿过模型工具、内部动作和飞书映射，不能在任一层被当作未提供。
import {describe,it,expect} from 'vitest';
import {validateToolCall,toolCallToCalendarAction} from '../src/tool-contract/index.js';
import {normalizeDecision} from '../src/contract/index.js';
import {mapUpdateEventPayload} from '../src/calendar/feishu/mapper.js';

describe('显式清空的共用合同',()=>{
 for(const patch of [{notes:''},{location:''},{notes:'',location:''}]){
  it(JSON.stringify(patch)+'逐层保留',()=>{
   const result=validateToolCall({toolName:'calendar.update_event',arguments:{target:{kind:'event_query',date:'2026-11-06',title:'合成会面'},patch}});
   expect(result.ok).toBe(true);if(!result.ok)return;
   const checked=normalizeDecision(toolCallToCalendarAction(result.call));
   expect(checked.ok).toBe(true);if(!checked.ok||checked.action.type!=='update_event')throw Error('没有保留修改动作');
   expect(checked.action.patch).toEqual(patch);
   const payload=mapUpdateEventPayload(checked.action.patch);
   if('notes' in patch)expect(payload.description).toBe('');
   if('location' in patch)expect(payload.location).toEqual({name:''});
  });
 }
 for(const patch of [{notes:null},{notes:{text:''}},{location:false}]){
  it('非法清空不与其他修改一起提交 '+JSON.stringify(patch),()=>expect(validateToolCall({toolName:'calendar.update_event',arguments:{target:{kind:'last_event'},patch:{...patch,title:'合成标题'}}}).ok).toBe(false));
 }
});
