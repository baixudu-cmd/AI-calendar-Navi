// 用新的合成对话检查组合操作覆盖、草案时段和目标隔离，不接入外部日历。
import assert from 'node:assert/strict';
import test from 'node:test';
import { openGroupReply, coversOpenGroup, compoundIntents, compoundCoverage, compoundContinuation } from '../next/legacy/contract/compound-continuation.js';
import { hasStartTimeEvidence } from '../next/legacy/tool-contract/time-evidence.js';
import { loadLegacyCore, prepareCoreAction } from '../next/core/legacy-loader.mjs';

const modules = await loadLegacyCore(new URL('../next/legacy/', import.meta.url).pathname);
const now = '2027-06-02T09:30:00+08:00';
const date = '2027-06-03';

// 每个草案有独立编号和时间要求，只有最后一轮产生的待补项才可继续。
function pendingState(entries) {
    return { conversation_context: { version:1, partial:false, turns:[
        {id:'last', actionType:'compose_turn', status:'complete', time:now, text:'两项安排，时间稍后补。', facts:[]}
    ], pending:entries.map(([title,preferredWindow],i)=>({
        id:'ctx:last:'+(i+1), draft:{title,date,preferredWindow,durationMinutes:35},
        missing:['startTime'], question:'几点开始？', sourceText:'明天'+title
    })) } };
}

// 在组合门禁和业务校验两处使用同一个真实待补编号。
function candidate(id,startTime,startTimeEvidence,extra={}) {
    return {toolName:'calendar.create_event', arguments:{continuationId:id,startTime,startTimeEvidence,...extra}};
}
function covered(group,call) {
    return coversOpenGroup(group,call.toolName,call.arguments,hasStartTimeEvidence);
}

test('补充钟点继承草案的时段，前后两次校验结果一致',()=>{
    const state=pendingState([['室内彩排','evening']]), text='八点半开始吧。';
    const group=openGroupReply(text,state,now);
    assert.equal(group?.members[0].preferredWindow,'evening');
    const call=candidate('ctx:last:1','20:30','八点半');
    assert.ok(covered(group,call));
    assert.equal(covered(group,candidate('ctx:last:1','08:30','八点半')),false);
    const action=prepareCoreAction(modules,call,{state,text,now,timezone:'Asia/Shanghai'});
    assert.equal(action.type,'create_event');
    assert.deepEqual([action.event.title,action.event.date,action.event.startTime,action.event.endTime],['室内彩排',date,'20:30','21:05']);
});

test('用户明确改口时可指定新时段，不能换日期、改标题或从别处借钟点',()=>{
    const state=pendingState([['室内彩排','evening']]), text='上午十点开始。';
    const group=openGroupReply(text,state,now);
    assert.ok(group?.members);
    assert.ok(covered(group,candidate('ctx:last:1','10:00','上午十点')));
    for(const call of [
        candidate('ctx:last:1','22:00','十点'),candidate('ctx:last:2','10:00','上午十点'),
        candidate('ctx:last:1','10:00','上午十点',{date:'2027-06-05'}),
        candidate('ctx:last:1','10:00','上午十点',{title:'另一场'}),
    ]) assert.equal(covered(group,call),false);
});

test('按同一标题补时间时不在两个同名事项间猜选',()=>{
    const state=pendingState([['排练课','morning'],['排练课','evening']]);
    assert.equal(openGroupReply('排练课八点半开始',state,now)?.ambiguous,true);
    assert.equal(openGroupReply('八点半开始',state,now)?.ambiguous,true);
});

test('活动类别后缀可省略，只认唯一名称，保留原日程标题和编号',()=>{
    const state=pendingState([['风筝制作课','evening'],['室内彩排','morning']]);
    const group=openGroupReply('风筝制作从晚上六点开始。',state,now);
    assert.deepEqual(group?.members.map(m=>[m.id,m.title]),[['ctx:last:1','风筝制作课']]);
    assert.equal(openGroupReply('室内六点开始',state,now),undefined);
    const collision=pendingState([['风筝制作课','evening'],['风筝制作会','morning']]);
    assert.equal(openGroupReply('风筝制作六点开始',collision,now)?.ambiguous,true);
});

test('已完成、过期、待核对或已取消的事项不能因钟点回复重新开始',()=>{
    const state=pendingState([['室内彩排','evening']]);
    for(const text of ['还是取消吧','九点以后可以吗','晚上九点以前','九点结束','另外九点去体检','改到周日吧']) {
        assert.equal(openGroupReply(text,state,now),undefined,text);
    }
    assert.equal(openGroupReply('八点半开始',state,'2027-06-03T00:01:00+08:00'),undefined);
    for(const flag of [{status:'uncertain'},{confirmationExpired:true},{responseMode:'review'},{responseMode:'hold'}]) {
        const copy=structuredClone(state);Object.assign(copy.conversation_context.pending[0],flag);
        assert.equal(openGroupReply('八点半开始',copy,now),undefined);
    }
});

test('识别双向语序和常用量词，漏改或漏建都不能通过',()=>{
    for(const [text,expected] of [
        ['请把验车时间调到周末，另外帮我记一场读剧会。',['update','create']],
        ['周日添个排练；把报名截止时间延后一刻钟。',['create','update']],
        ['先把报销核对提前一刻钟，接着约一节普拉提。',['update','create']],
        ['明天帮我记个拍摄，再把我的咨询换到周三。',['create','update']],
        ['把答辩改到下周，另加一场预演，然后新建一次内部评审。',['update','create','create']],
    ]) {
        const kinds=compoundIntents(text);
        assert.deepEqual(kinds,expected,text);
        assert.equal(compoundCoverage(kinds,'calendar.update_event',{}),false);
        assert.equal(compoundCoverage(kinds,'calendar.create_event',{}),false);
        assert.equal(compoundCoverage(kinds,'calendar.update_and_create_events',{updates:[{}],events:expected.filter(k=>k==='create').map(()=>({}))}),true);
    }
});

test('提醒调整、条件指令、取消动作和活动名称内的命令都不产生额外写入要求',()=>{
    for(const text of [
        '给读书会加个提醒，提前二十分钟。',
        '把访谈改到周六，再加个备注说带电脑。',
        '如果周日有空就加场排练，然后把周一的改到周三。',
        '取消排练，另外新建一场练声。',
        '周六安排“把打卡时间调到周五，接着记一个工时”的讨论。',
        '把访谈提前半小时，之后给我发个通知。',
    ]) assert.deepEqual(compoundIntents(text),[],text);
});

test('整组未写时补时保留原交代，执行过或被新话题打断时不重放',()=>{
    const original='把质检调到下周二；另外添一堂声乐课。';
    const state={conversation_context:{turns:[{id:'u',text:original,time:now,actionType:'clarify',status:'complete'}],
        pending:[{id:'ctx:u',missing:['startTime'],draft:{title:'声乐课'}}]}};
    const resumed=compoundContinuation('下午三点半开始',state,now);
    assert.deepEqual(resumed?.kinds,['update','create']);
    assert.equal(resumed.source,original+'\n下午三点半开始');
    const turn=state.conversation_context.turns[0];
    turn.changes=[{kind:'update'}];assert.equal(compoundContinuation('下午三点半开始',state,now),undefined);
    turn.changes=[];state.conversation_context.turns.push({...turn,id:'new',actionType:'list_events'});
    assert.equal(compoundContinuation('下午三点半开始',state,now),undefined);
});

// 正式组合工具会经过两次合同规范化，丢失时段会让下一轮失去原来的时间依据。
test('新建并追问保留有效时段，补完的活动沿用原用时，消息重投不再新建',async()=>{
    const { createSandbox }=await import('./sandbox.mjs');
    const sandbox=createSandbox({id:'evening',now},{
        createMemorySeedLiteStore:modules.seed.createMemorySeedLiteStore,
        createMemoryWechatReminderStore:modules.reminders.createMemoryWechatReminderStore
    });
    const state=modules.state.createShortTermStateStore();
    const createDraft={title:'社团合唱',date,preferredWindow:'evening',durationMinutes:55};
    const first={toolName:'calendar.create_and_clarify',arguments:{
        events:[{title:'整理幕布',date,startTime:'11:00',startTimeEvidence:'上午十一点',endTime:'11:30'}],
        clarification:{question:'待补时间',missing:['startTime'],createDraft}
    }};
    const calls=[];
    const decide=async request=>{
        calls.push(request.text);
        if (calls.length===1) return prepareCoreAction(modules,first,request);
        const group=openGroupReply(request.text,request.state,now);
        assert.equal(group?.members[0].preferredWindow,'evening');
        const call=candidate(group.members[0].id,'18:45','六点三刻');
        assert.equal(covered(group,call),true);
        return prepareCoreAction(modules,call,request);
    };
    const turn=(messageId,text)=>modules.api.handleCalendarAgentRequest({
        state,messageId,text,requestId:messageId,now,timezone:'Asia/Shanghai',
        calendar:sandbox.calendar,saveInteractionState:async()=>{},decisionClient:{decide}
    });
    const original='明天上午十一点整理幕布，半小时。晚上社团合唱，五十五分钟。';
    const invalid=structuredClone(first);
    invalid.arguments.clarification.createDraft.preferredWindow='unknown';
    assert.equal(prepareCoreAction(modules,invalid,{state:state.snapshot(),text:original,now}).action,'__tool_schema_rejected__');
    const one=await turn('a',original);
    assert.equal(one.ok,true,JSON.stringify(one));
    assert.equal(state.snapshot().conversation_context.pending[0].draft.preferredWindow,'evening');
    assert.equal(sandbox.events.length,1);
    const two=await turn('b','六点三刻开始吧。');
    assert.equal(two.ok,true,JSON.stringify(two));
    await turn('b','六点三刻开始吧。');
    assert.deepEqual(sandbox.events.map(e=>[e.title,e.start,e.end]),[
        ['整理幕布',date+' 11:00',date+' 11:30'],['社团合唱',date+' 18:45',date+' 19:40']
    ]);
    assert.equal(state.snapshot().conversation_context.pending.length,0);
    assert.equal(calls.length,2);
});
