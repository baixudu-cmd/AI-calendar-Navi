// 在隔离日历核实整场移动方向、起止一致性和单端修改的保护。
import assert from 'node:assert/strict';
import test from 'node:test';
import {durationRequest,prepareDurationSelection} from '../next/legacy/agent-api/duration-selection.js';
import {resolveExecutableAction} from '../next/legacy/agent-api/update-flow.js';
import {createShortTermStateStore} from '../next/legacy/state/index.js';

const clock={now:'2029-06-04T00:50:00Z',timezone:'Asia/Shanghai'};
const row={id:'paper',title:'纸样验收会',start:'2029-06-05 12:40',end:'2029-06-05 13:15'};

// 同时核对模型摘录和原句，最终读取已验证的真实修改字段。
async function movement(words,extra='',options={}) {
    const selector={operation:'shift',dayText:'明天',order:'shortest',category:'meeting',orderText:'最短',
        changeText:words,...(extra&&{extraConstraint:extra}),...options};
    const input={...clock,state:createShortTermStateStore(),calendar:{async listEvents(q){
        assert.deepEqual(q,{date:'2029-06-05'});
        return {ok:true,complete:true,data:[structuredClone(row)]};
    }}};
    const req=durationRequest('把明天最短的会议'+words+(extra?'，'+extra:''),input,{type:'calendar_duration_selection',selector});
    if (!req?.patch) return;
    const out=await prepareDurationSelection(req,input);
    if (!out.action) return;
    const verified=await resolveExecutableAction(out.action,input.state,input.calendar,input.now,input.timezone,true,out.candidate,false,true);
    return verified.action?.patch;
}
test('口语方向与起止同时移动保持相同增量',async()=>{
    for(const words of ['整体往后推一刻钟','起止时间都向后挪十五分钟','开始和结束一起推后十五分钟']){
        const patch=await movement(words,'结束时间也跟着延后');
        assert.deepEqual([patch?.startTime,patch?.endTime],['12:55','13:30'],words);
    }
    for(const words of ['整场往前提半个小时','整体前移三十分钟']){
        const patch=await movement(words,'散会时间也一起提前三十分钟');
        assert.deepEqual([patch?.startTime,patch?.endTime],['12:10','12:45'],words);
    }
});
test('尾句方向或增量冲突时，即便模型只摘录主句也不得改期',async()=>{
    for(const tail of ['结束时间也跟着提前','散会时间同步往前挪','结束也往后推一个小时','结束时间保持原样']){
        for (const opts of [{},{extraConstraint:undefined}])assert.equal(await movement('延后半小时',tail,opts),undefined,tail);
    }
});
test('单独调整结束时刻不能误移整个会议',async()=>{
    for(const words of ['只把结束时间往后推一刻钟','只调整散会时刻提前半小时','结束也往后移二十分钟','结束时间整体推迟半小时'])
        assert.equal(await movement(words),undefined,words);
});
test('绝对改期必须用日历原时间核实跟随方向',async()=>{
    const options={operation:'reschedule',newTime:'14:35'};
    const later=await movement('改到下午两点三十五','结束时间也一起往后移',options);
    assert.deepEqual([later?.startTime,later?.endTime],['14:35','15:10']);
    assert.equal(await movement('改到下午两点三十五','结束时间也同步提前',options),undefined);
});
test('显式跟随时可沿用整场方向，单独的推不能证明方向',async()=>{
    const patch=await movement('开始时间向后移一刻钟','结束时间也跟着推');
    assert.deepEqual([patch?.startTime,patch?.endTime],['12:55','13:30']);
    for (const extra of ['结束时间推','结束时间也推','结束时间也跟着往前推','结束时间也跟着提前半小时'])
        assert.equal(await movement('向后移一刻钟',extra),undefined,extra);
    for (const word of ['结束时间先往后挪一刻钟','散会时间稍微提前半小时','结束时间帮我推迟半小时','只把开始时间往后挪半小时','推半小时'])
        assert.equal(await movement(word),undefined,word);
});
