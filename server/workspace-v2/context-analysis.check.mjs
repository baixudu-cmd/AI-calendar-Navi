// 跨模式分析检查：真实执行工作区流水线，模型和日历均为内存替身，不写真实日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWorkspaceRuntime } from './index.mjs';

// 用已知会议和草案检查上下文交接、调用轮数及写入次数。
async function fixture(title, fail=false) {
  const calls=[],values=new Map();let expectedDraft,writes=0;
  const runtime=await createWorkspaceRuntime({directory:await fs.mkdtemp(path.join(os.tmpdir(),'navi-context-analysis-')),secretStore:{get:async key=>values.get(key),set:async(key,value)=>values.set(key,value)},connectorFactory:()=>({discover:async()=>[{id:'memory',name:'内存',writable:true}],list:async()=>{if(fail)throw Error('来源失败');return[{id:'confirmed',title:'已定评审',start:'2099-11-01T16:00:00+08:00',end:'2099-11-01T17:00:00+08:00'}];},create:async()=>{writes++;throw Error('禁止真实写入');}}),model:async(messages,options)=>{
    calls.push({messages,options});
    if(options.task==='calendar-analysis') {
      const source=JSON.parse(messages.at(-1).content);
      assert(JSON.stringify(source).includes(title));assert(!JSON.stringify(source).includes('innerToken'));
      return JSON.stringify({scope:'scheduling',observations:[{text:`${title}仍是待确认草案，已记录的评审在16点开始。`,factIds:[expectedDraft]}],suggestions:[{text:'可以先核对过渡时间，再确认草案。',factIds:['range']}]});
    }
    if(calls.length===1&&!fail)return JSON.stringify({scope:'scheduling',events:[{title,start:'2099-11-01T14:00:00+08:00',end:'2099-11-01T15:30:00+08:00',location:'A座2406'}]});
    const context=JSON.parse(messages.at(-1).content).userPreferences.activeContext;
    if(expectedDraft){const old=context.drafts.find(item=>item.id===expectedDraft);assert.equal(old.event.title,title);assert.equal(old.event.location,'A座2406');assert.equal(old.status,'draft');}
    return JSON.stringify({scope:'scheduling',query:{startDate:'2099-11-01',endDate:'2099-11-01'},analysisRequested:true});
  }});
  const request=(action,input={})=>runtime.request({action,input});
  const account=await request('account_connect',{provider:'feishu',credentials:{}});await request('preferences_save',{defaultCalendarId:account.calendars[0].id});
  return{request,calls,get writes(){return writes;},setDraft(id){expectedDraft=id;}};
}

for(const title of ['客户沟通','服务器安全评审会','基金拜访']) {
  test(`切换模式后继续分析同一安排：${title}`,async()=>{
    const f=await fixture(title);
    const draft=await f.request('chat',{focus:'calendar',text:`明天下午两点${title}，一小时半，A座2406`});assert.equal(draft.ok,true);f.setDraft(draft.drafts[0].draft.planId);
    const result=await f.request('chat',{focus:'general',text:'那下午会不会太赶？',messageId:'analyze-once'});
    assert.equal(result.ok,true,JSON.stringify(result));assert(result.reply.includes(title));assert(result.reply.includes('待确认'));assert.equal(result.analysis.scope,'scheduling');
    assert.equal(f.calls.length,3);assert.equal(f.calls[2].options.task,'calendar-analysis');assert.equal(f.writes,0);
    const duplicate=await f.request('chat',{focus:'general',text:'那下午会不会太赶？',messageId:'analyze-once'});assert.equal(duplicate.duplicate,true);assert.equal(f.calls.length,3);
  });
}

test('来源不完整时保留查询事实，停止后续分析模型调用',async()=>{
  const f=await fixture('合成',true);const result=await f.request('chat',{focus:'general',text:'明天下午会太赶吗'});
  assert.equal(result.ok,true);assert.equal(result.facts.complete,false);assert.equal(f.calls.length,1);assert.equal(f.writes,0);assert(!result.analysis);
});
