// 读写共用的日程定位检查。用内存日历验证新请求、旧草案和同名场次。
import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeDecision} from '../next/legacy/contract/index.js';
import {validateToolCall} from '../next/legacy/tool-contract/validator.js';
import {findEventsByStructuredQuery} from '../next/legacy/agent-api/event-query.js';
import {handleCalendarAgentRequest} from '../next/legacy/agent-api/index.js';
import {createShortTermStateStore} from '../next/legacy/state/index.js';

const date='2028-08-11';
const title='布景讨论';
const target={kind:'event_query',date,title,startTime:'15:35:00'};
const patch={location:'南厅'};
const rows=[
    {id:'earlier',title,start:date+' 10:00',end:date+' 10:25'},
    {id:'chosen',title,start:date+' 15:35',end:date+' 16:00'},
    {id:'other',title:'试灯',start:date+' 15:35',end:date+' 16:00'},
];

// 工具校验与内部动作必须接受相同的时刻，非法值不得退回只按标题查询。
function normalize(startTime) {
    const args={target:{...target,startTime},patch};
    const tool=validateToolCall({toolName:'calendar.update_event',arguments:args});
    const action=normalizeDecision({type:'update_event',...args});
    return [tool.call?.arguments?.target,action.action?.target];
}

test('新请求只消去零秒，不能放宽错误的钟点、非零秒和时区',()=>{
    for (const time of ['15:35','15:35:00'])
        for (const parsed of normalize(time)) assert.deepEqual(parsed,{...target,startTime:'15:35'});
    for (const time of ['15:35:01','15:35:00Z','15:61','','25:35',null,[]])
        assert.deepEqual(normalize(time),[undefined,undefined]);
});

test('历史动作重新读取时同样核对日期、标题、分钟和实际秒数',async()=>{
    const listEvents=async()=>({ok:true,complete:true,data:[...rows,
        {...rows[1],id:'another',start:date+' 15:35:25'},
        {...rows[1],id:'other-day',start:'2028-08-12 15:35',end:'2028-08-12 16:00'},
    ]});
    for (const startTime of ['15:35:00','15:35','15:35:25','15:35:00+02:00']){
        const result=await findEventsByStructuredQuery({...target,startTime},null,{listEvents});
        assert.deepEqual(result.events.map(e=>e.id),['15:35:00','15:35'].includes(startTime)?['chosen']:[]);
    }
});

test('微信动作选中同名场次后只改该场地点，重投时不再写',async()=>{
    const items=structuredClone(rows), writes=[];
    const calendar={
        async listEvents(){return {ok:true,complete:true,data:structuredClone(items)};},
        async updateEvent({eventId,patch}){
            const event=items.find(e=>e.id===eventId);
            writes.push(eventId);
            Object.assign(event,patch);
            return {ok:true,data:structuredClone(event)};
        },
    };
    const input={now:'2028-08-09T10:00:00+08:00',timezone:'Asia/Shanghai',
        text:'后天15:35的布景讨论地点改到南厅',messageId:'precision-1',
        state:createShortTermStateStore(),calendar,decisionClient:{decide:async()=>({type:'update_event',target,patch})}};
    const result=await handleCalendarAgentRequest(input);
    assert.ok(result.ok,result.reply);
    await handleCalendarAgentRequest(input);
    assert.deepEqual(writes,['chosen']);
    assert.deepEqual(items,[rows[0],{...rows[1],location:'南厅'},rows[2]]);
});
