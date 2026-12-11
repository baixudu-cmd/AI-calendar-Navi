// 开发检查只调用合成日历和内存库，受控模型选择仍通过正常工具及写入核对。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSandbox } from './sandbox.mjs';
const path=fileURLToPath(new URL('../next',import.meta.url));
const load=file=>import(pathToFileURL(path+'/'+file));
const [contract,{loadLegacyCore},{createNaviCore},{createMemoryRepository}]=await Promise.all([
    load('legacy/contract/compound-continuation.js'),load('core/legacy-loader.mjs'),load('core/service.mjs'),load('persistence/index.mjs')
]);
const now='2026-12-10T09:00:00+08:00', original='把设备复核挪到周五下午三点，另外安排一场展板校样，日期也在周五。';
const modules=await loadLegacyCore(path+'/legacy');
// 模拟真实工具调用响应，便于专门检查选错工具后是否仍有机会纠正。
function call(name,args,id){
    return {model:'synthetic',choices:[{index:0,finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call-'+id,type:'function',function:{name:'select_'+name.replaceAll('.','_'),arguments:JSON.stringify(args)}}]}}]};
}
const patch={target:{kind:'event_query',title:'设备复核'},patch:{date:'2026-12-11',startTime:'15:00',startTimeEvidence:'下午三点'}};
const created={title:'展板校样',date:'2026-12-11',startTime:'17:00',startTimeEvidence:'下午五点'};
// 每项开发检查使用独立内存状态，固定日期并观察日历的最终值。
test('补时间后修正遗漏的单项操作，读回两处变更，重收不重复',async()=>{
    const scope={tenantId:'development',userId:'compound'},repo=createMemoryRepository();
    const sandbox=createSandbox({id:'compound',now,initialEvents:[{id:'old',title:'设备复核',start:'2026-12-11 11:00',end:'2026-12-11 11:30'}]}, {createMemorySeedLiteStore:modules.seed.createMemorySeedLiteStore,createMemoryWechatReminderStore:modules.reminders.createMemoryWechatReminderStore});
    const contexts=[], traces=[], choices=[
        ['assistant.clarify',{missing:['startTime'],createDraft:{title:'展板校样',date:'2026-12-11'}}],
        ['calendar.update_event',patch],
        ['calendar.update_and_create_events',{updates:[patch],events:[created]}],
    ];
    const complete=async payload=>{
        const item=JSON.parse(payload.messages.find(m=>m.role==='user').content);
        if(payload.tools){
            contexts.push(item);
            const index=contexts.length-1;
            assert.ok(choices[index],'意外模型调用 '+JSON.stringify(traces));
            return call(...choices[index],index);
        }
        return {model:'synthetic',choices:[{message:{role:'assistant',content:JSON.stringify({scope:'scheduling',outcomeStates:(item.operations||[]).map(({operationId,state})=>({operationId,state})),paragraphs:[]})}}]};
    };
    const settings={modules,repository:repo,complete,clock:()=>now,onTrace:e=>traces.push(e),calendarDirectory:{async getDefaultTarget(){return {calendarId:'mem',accountId:'mem',provider:'feishu',timezone:'Asia/Shanghai'}},async bindAdapter(){return sandbox.calendar}}};
    const turn=(messageId,text)=>createNaviCore(settings).handle({scope,conversationId:'dev',messageId,text});
    const r1=await turn('dev-1',original);
    assert.equal(r1.actionType,'clarify',JSON.stringify(r1)); assert.equal(sandbox.events.length,1);
    const r2=await turn('dev-2','下午五点。');
    assert.equal(r2.ok,true,JSON.stringify({r2, traces, seen:contexts.map(c=>({text:c.text,ops:c.requestedOperations}))}));
    assert.equal(r2.actionType,'update_and_create_events',JSON.stringify(r2));
    assert.match(contexts[1].text,/设备复核/);
    assert.deepEqual(sandbox.events.map(e=>[e.title,e.start]),[['设备复核','2026-12-11 15:00'],['展板校样','2026-12-11 17:00']]);
    await turn('dev-2','下午五点。');
    assert.equal(sandbox.events.length,2);
});
// 旧请求只有在相邻的纯时间补充后才可以重新解析。
const state={conversation_context:{turns:[{id:'u',status:'complete',actionType:'clarify',text:original,time:now}],pending:[{id:'ctx:u',missing:['startTime']}] }};
for(const input of ['周五下午4点半。','Tomorrow at 17:00.','下周一三点吧']){
    test('续接缺少的时间 '+input,()=>assert.equal(contract.compoundContinuation(input,state,now)?.id,'ctx:u'));
}
for(const input of ['明天别安排了','算了','查下明天有空吗','改成另一个活动','或者下周二吧','cancel it at 4pm']){
    test('独立交代不借用旧写入 '+input,()=>assert.equal(contract.compoundContinuation(input,state,now),undefined));
}
test('已经写过任一场或查询打断后都不重放整组',()=>{
    for(const last of [{...state.conversation_context.turns[0],operations:[{calendarChanged:true}]},{...state.conversation_context.turns[0],actionType:'list_events'}]){
        assert.equal(contract.compoundContinuation('三点',{conversation_context:{...state.conversation_context,turns:[last]}},now),undefined);
    }
});
test('自然语序不规定更新必须出现在创建之前',()=>{
    assert.deepEqual(contract.compoundIntents('Book an appointment for the dogs and then postpone the equipment review.'),['create','update']);
    assert.deepEqual(contract.compoundIntents('请新建一次看样，顺便把巡检推迟半小时。'),['create','update']);
});
// 初轮已经写入一场时，二轮只读取两条待补记录；已知日期不同，模型交叉引用要退回重选。
test('同时续两份待补，分别继承原来的日期，已办的首场只写一次',async()=>{
    const repo=createMemoryRepository(),scope={tenantId:'development',userId:'partial'};
    const sandbox=createSandbox({id:'partial',now},{createMemorySeedLiteStore:modules.seed.createMemorySeedLiteStore,createMemoryWechatReminderStore:modules.reminders.createMemoryWechatReminderStore});
    const first={title:'领测试箱',date:'2026-12-11',startTime:'09:00',startTimeEvidence:'九点'};
    const plans=[{title:'装箱清点',date:'2026-12-12'},{title:'标签复查',date:'2026-12-13'}];
    const decisions=[
        ()=>['assistant.compose_turn',{steps:[{toolName:'calendar.create_event',arguments:first},...plans.map(p=>({toolName:'assistant.clarify',arguments:{missing:['startTime'],createDraft:p}}))]}],
        c=>{
            assert.equal(c.unfinishedSteps?.members.length,2,JSON.stringify(c.unfinishedSteps));
            return ['calendar.create_event',{...first,startTimeEvidence:'九点'}];
        },
        c=>['assistant.compose_turn',{steps:plans.map((p,i)=>({toolName:'calendar.create_event',arguments:{continuationId:c.unfinishedSteps.members[i].id,startTime:i?'17:00':'15:00',startTimeEvidence:i?'下午五点':'下午三点'}}))}],
    ];
    let calls=0;
    const complete=async payload=>{
        const context=JSON.parse(payload.messages.find(m=>m.role==='user').content);
        if(payload.tools){const choose=decisions[calls++];assert.ok(choose,'额外模型轮');return call(...choose(context),calls)}
        return {model:'synthetic',choices:[{message:{role:'assistant',content:JSON.stringify({scope:'scheduling',outcomeStates:(context.operations||[]).map(({operationId,state})=>({operationId,state})),paragraphs:[]})}}]};
    };
    const settings={modules,repository:repo,complete,clock:()=>now,calendarDirectory:{async getDefaultTarget(){return {calendarId:'mem',accountId:'mem',provider:'feishu',timezone:'Asia/Shanghai'}},async bindAdapter(){return sandbox.calendar}}};
    const turn=(messageId,text)=>createNaviCore(settings).handle({scope,conversationId:'dev',messageId,text});
    const r1=await turn('partial-1','周五九点领测试箱；周六装箱清点；周日标签复查。后两件几点我再告诉你。');
    assert.equal(r1.ok,true,JSON.stringify(r1)); assert.equal(sandbox.events.length,1);
    const rAmbiguous=await turn('partial-a','下午三点');
    assert.equal(rAmbiguous.actionType,'clarify',JSON.stringify(rAmbiguous));
    assert.equal(sandbox.events.length,1); assert.equal(calls,1);
    const r2=await turn('partial-2','装箱清点下午三点，标签复查下午五点。');
    assert.equal(r2.ok,true,JSON.stringify({r2,calls,events:sandbox.events}));
    assert.deepEqual(sandbox.events.map(e=>[e.title,e.start]),[['领测试箱','2026-12-11 09:00'],['装箱清点','2026-12-12 15:00'],['标签复查','2026-12-13 17:00']]);
    await turn('partial-2','装箱清点下午三点，标签复查下午五点。'); assert.equal(sandbox.events.length,3);
});
