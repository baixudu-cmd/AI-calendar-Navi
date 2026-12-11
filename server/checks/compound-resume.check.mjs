// 只使用合成会话检查整轮恢复、部分续办及授权边界，绝不读写日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import { compoundContinuation, compoundCoverage, openGroupReply } from '../next/legacy/contract/compound-continuation.js';

const now='2027-07-07T10:00:00+08:00';
const title='手工装帧课';
const original='把器材检查移到周末，再约一节手工装帧课。';

// 未执行的追问和已创建部分日程的组合共用一份待补草案。
function fixture(partial=false) {
    return {conversation_context:{turns:[{
        id:'t1',status:'complete',actionType:partial?'compose_turn':'clarify',time:now,text:original,
        changes:partial?[{kind:'create'}]:[],operations:[{type:'clarify',ok:true,calendarChanged:false}]
    }],pending:[{id:partial?'ctx:t1:2':'ctx:t1',missing:['startTime'],draft:{title,date:'2027-07-09'}}]}};
}

test('只省略活动类型时，整组待办和部分续办都引用原编号',()=>{
    for(const text of ['手工装帧从下午四点开始。','下午四点开装帧。','下午四点开手工装帧课。']) {
        const resumed=compoundContinuation(text,fixture(),now);
        assert.equal(resumed?.source,original+'\n'+text);
        assert.deepEqual(resumed.kinds,['update','create']);
        assert.equal(compoundCoverage(resumed.kinds,'calendar.create_event',{}),false);
        const partial=fixture(true);
        assert.equal(compoundContinuation(text,partial,now),undefined);
        assert.deepEqual(openGroupReply(text,partial,now)?.members.map(m=>m.id),['ctx:t1:2']);
    }
});

test('跨轮出现任何写入、失败、查询或跨日都不能借用原来的整组请求',()=>{
    for(const patch of [{changes:[{kind:'create'}]},{operations:[{type:'update_event',ok:true,calendarChanged:true}]},
        {operations:[{type:'remember_todo',ok:true,calendarChanged:false}]},{operations:[{type:'clarify',ok:false}]},
        {time:'2027-07-06T23:59:59+08:00'},{actionType:'list_events'}]) {
        const state=fixture(), origin=state.conversation_context.turns[0];
        state.conversation_context.turns.push({...origin,id:'t2',text:'周五'});
        Object.assign(origin,patch);
        assert.equal(compoundContinuation('下午四点',state,now),undefined,JSON.stringify(patch));
    }
});

test('其他计划、待选时间和不相符的当前草案都要阻止重放',()=>{
    for(const extra of [{pending_plan:{status:'draft'}},{pending_schedule:{options:[{}]}},
        {pending_clarification:{createDraft:{title:'另一个事项'}}},{pending_resolution:{status:'uncertain'}},{pending_conflict:{}},{pending_delete:{}}]) {
        assert.equal(compoundContinuation('下午四点',{...fixture(),...extra},now),undefined);
    }
    const state=fixture();
    state.conversation_context.pending.push({...state.conversation_context.pending[0],id:'ctx:other'});
    assert.equal(compoundContinuation('手工装帧下午四点',state,now),undefined);
});

test('同一关键词指向多项时必须澄清，不能把新动作当作时间补充',()=>{
    const mixed=fixture();
    mixed.conversation_context.turns[0].text='把装帧质检移到周末，再约一节手工装帧课。';
    assert.equal(compoundContinuation('下午四点开装帧',mixed,now),undefined);
    const group=fixture(true), pending=group.conversation_context.pending;
    pending.push({...pending[0],id:'ctx:t1:3',draft:{title:'装帧讲座'}});
    assert.equal(openGroupReply('下午四点开装帧',group,now)?.ambiguous,true);
    for(const text of ['下午四点开别的会','下午四点开装帧？','不去手工装帧了','手工装帧下午四点以后','下午四点开装帧，另外约晚饭','明天开装帧']) {
        assert.equal(compoundContinuation(text,fixture(),now),undefined,text);
    }
});
