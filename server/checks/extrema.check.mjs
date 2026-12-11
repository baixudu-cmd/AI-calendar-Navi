// 用内存日历检验时长比较的时区、权限、范围和改期结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root = fileURLToPath(new URL('../next/legacy/',import.meta.url));
const {rankDurations,durationRequest} = await import(pathToFileURL(root+'agent-api/duration-selection.js'));
const {handleCalendarAgentRequest} = await import(pathToFileURL(root+'agent-api/index.js'));
const {createShortTermStateStore} = await import(pathToFileURL(root+'state/index.js'));
const clock = {now:'2026-02-12T20:00:00Z',timezone:'Asia/Shanghai'};
const date = '2026-02-14';
const query = {query:{date},order:'max',category:'meeting'};
const events = [
    {id:'M1',title:'印刷评审',start:date+' 10:00',end:date+' 11:20'},
    {id:'M2',title:'编辑碰头',start:date+' 16:15',end:date+' 16:30'},
    {id:'P',title:'专注写作',start:date+' 06:00',end:date+' 09:59'}
];
const full = (data)=>({ok:true,complete:true,data});
// 每次对话使用全新租户状态及隔离日历，断言直接读取最终排期。
function session(rows, extra = {}) {
    const state=createShortTermStateStore(),writes=[];
    const data=structuredClone(rows);
    const calendar={async listEvents(q) {return full(data.filter(e=>q.date ? e.start.startsWith(q.date) :
        e.start.slice(0,10)>=q.range.startDate && e.start.slice(0,10)<=q.range.endDate));},
    async updateEvent({eventId,patch}) {writes.push(eventId);const e=data.find(row=>row.id===eventId); assert.ok(e&&!e.readonly);
        e.start=patch.date+' '+patch.startTime; e.end=(patch.endDate||patch.date)+' '+patch.endTime;
        return {ok:true,data:structuredClone(e)};},...extra};
    let n=0;
    return {data,state,writes,say:(text,decision={action:'list_events',date})=>handleCalendarAgentRequest({...clock,messageId:'fixture-'+(++n),
        text,state,calendar,decisionClient:{decide:async()=>decision}})};
}
test('根据本地日期和时区读取日期窗口',()=> {
    assert.deepEqual(durationRequest('明天最长的那场会',clock).query,{date});
    assert.deepEqual(durationRequest('What is my shortest meeting next week?',clock).query,{range:{startDate:'2026-02-16',endDate:'2026-02-22'}});
});
test('按发生的真实时间比较春天的跨夏令时时段',()=> {
    const day='2026-03-08';
    const rows=[{id:'1',title:'例会',start:day+' 01:30',end:day+' 03:30'},{id:'2',title:'复盘',start:day+' 08:00',end:day+' 09:15'}];
    assert.equal(rankDurations(full(rows),{...query,query:{date:day}},'America/New_York').events[0].id,'2');
});
test('无法从日历区分的夏令时重合时刻不能授权改期',()=> {
    const day='2026-11-01';
    const rows=[{id:'1',title:'晨会',start:day+' 01:30',end:day+' 03:00'}];
    assert.ok(rankDurations(full(rows),{...query,query:{date:day}},'America/New_York').held);
});
test('完整日期可以比较时长和并列场次，保留实际读到的场次',()=> {
    const tie={...events[0],id:'M3',title:'排班例会',start:date+' 13:00',end:date+' 14:20'};
    assert.deepEqual(rankDurations(full([...events,tie]),query,clock.timezone).events.map(x=>x.id),['M1','M3']);
    assert.deepEqual(rankDurations(full(events),{...query,order:'min'},clock.timezone).events.map(x=>x.id),['M2']);
});
test('缺少权限、部分分页和未知结束时刻都不能当作已查全',()=> {
    const elapsed={...events[0],end:undefined};
    for (const read of [{ok:false},{...full(events),partial:true},{...full(events),complete:false},full([elapsed]),full([events[0],events[0]])])
        assert.ok(rankDurations(read,query,clock.timezone).held);
});
test('类型不明的条目只有可能改变排名时才中止',()=> {
    const unknown={...events[0],title:'样书校对',id:'X',end:date+' 12:10'};
    assert.ok(rankDurations(full([...events,unknown]),query,clock.timezone).held);
    assert.equal(rankDurations(full([...events,{...unknown,end:date+' 10:02'}]),query,clock.timezone).events[0].id,'M1');
});
test('限定人员和否定动作时拒绝自行扩大范围',async()=> {
    const f=session(events);
    await f.say('不要把明天最长的会往后挪半小时');
    await f.say('把明天跟方晨开的最长会议提前半小时');
    assert.deepEqual(f.writes,[]);
});
test('只读查询核对目标并写入当轮指代',async()=> {
    const f=session(events);
    const r=await f.say('明天哪场会议时间最长？');
    assert.match(r.reply,/印刷评审/); assert.match(r.reply,/80/);
    assert.deepEqual(f.state.snapshot().conversation_context.discussion.activeEventIds,['M1']); assert.deepEqual(f.writes,[]);
});
test('查清唯一目标后整场平移并保留原时长',async()=> {
    const f=session(events);
    const r=await f.say('把明天最长的会议推迟半小时');
    assert.equal(r.ok,true,r.reply); assert.deepEqual(f.writes,['M1']);
    assert.deepEqual([f.data[0].start,f.data[0].end],[date+' 10:30',date+' 11:50']);
});
test('新时段冲突或只读权限保留原日程',async()=> {
    for(const rows of [[...events,{id:'X',title:'午餐',start:date+' 11:30',end:date+' 11:59'}],
        events.map(e=>({...e,readonly:true}))]) {
        const f=session(rows);
        const r=await f.say('把明天最长的会议往后挪半小时');
        assert.equal(r.ok,false,r.reply); assert.deepEqual(f.writes,[]);
        assert.deepEqual(f.data,rows);
    }
});
test('并列场次只有经本人选择才平移',async()=> {
    const another={...events[0],id:'G',title:'日刊评审',start:date+' 13:00',end:date+' 14:20'};
    const f=session([...events,another]);const r=await f.say('明天最长的会议提前半小时');
    assert.equal(r.actionType,'clarify',r.reply); assert.deepEqual(f.writes,[]);
    const selected=await f.say('第二场',{action:'clarify',question:'哪一场？',missing:['target']});
    assert.equal(selected.ok,true,selected.reply);assert.deepEqual(f.writes,['G']); assert.equal(f.data.at(-1).start,date+' 12:30');
});
test('供应商拒绝读取时保留所有日期',async()=> {
    const f=session(events,{async listEvents(){return {ok:false,message:'access denied'};}});
    const r=await f.say('把明天最长的会议推迟半小时');
    assert.equal(r.ok,false); assert.deepEqual(f.writes,[]);
});
test('按当前账号的日期归属处理含偏移时间',()=> {
    const row={id:'Z',title:'编务例会',start:'2026-02-13T21:00:00Z',end:'2026-02-14T06:30:00+08:00'};
    const r=rankDurations(full([row]),{...query,period:'上午'},clock.timezone);
    assert.equal(r.events[0].start,'2026-02-14 05:00');assert.equal(r.duration,90*60000);
});
test('姓名匹配需要供应商字段，未知名单可能改变结果时继续追问',async()=> {
    const f=session(events.map((e,i)=>({...e,attendees:[{name:i===1?'邱宜':'封朗'}],attendeesComplete:true})));
    const r=await f.say('我明天和邱宜开的会哪场时间最长？');
    assert.match(r.reply,/编辑碰头/); assert.doesNotMatch(r.reply,/印刷评审/);
});
test('重复追问不会让模型丢掉未证实的同事关系',async()=> {
    const f=session(events);
    const forged={action:'update_event',target:{kind:'event_query',title:'印刷评审',date},patch:{},adjustment:{kind:'shift',minutes:30}};
    for(const text of ['Move my longest meeting with colleagues tomorrow back by 30 minutes','I have no details, please check it yourself and move it.','Just do what I asked.']) {
        const result=await f.say(text,forged);
        assert.deepEqual(f.writes,[],result.reply);
        assert.ok(f.state.snapshot().pending_duration_selection,result.reply);
    }
});
test('有明示同事关系时仍可按实际时长修改',async()=>{
    const rows=events.map((e,i)=>({...e,attendeesComplete:true,attendees:[{name:'陆遥',relationship:i===0?'colleague':'family'}]}));
    const f=session(rows);
    const r=await f.say('Move my longest meeting with colleagues tomorrow back by 30 minutes');
    assert.equal(r.ok,true,r.reply);assert.deepEqual(f.writes,['M1']);
});
test('查询后可以只问另一个时长方向',async()=>{
    const f=session(events);await f.say('明天的会里，哪场开得最久？');
    const r=await f.say('那最短的呢？');assert.match(r.reply,/编辑碰头/);assert.deepEqual(f.writes,[]);
});
// 模型提交比较方法后，服务端核实条件并从实际日历确定对象。
const select = opts=>({type:'calendar_duration_selection',selector:{order:'longest',category:'meeting',operation:'read',orderText:'最久',dayText:'明天',...opts}});
test('模型选择器保留口语中的日期和实际比较方式',async()=>{
    const f=session(events);
    const r=await f.say('麻烦翻翻明天的安排哈，我好奇拖得最久的会议大概要占掉我多久呀？',select());
    assert.match(r.reply,/印刷评审/);assert.deepEqual(f.writes,[]);
});
test('模型选择的移动幅度要回到原话核对',async()=>{
    const f=session(events);
    const r=await f.say('明天开得最久的会议，能帮我推迟半小时吗？',select({operation:'shift',changeText:'推迟半小时'}));
    assert.equal(r.ok,true,r.reply);assert.deepEqual(f.writes,['M1']);assert.equal(f.data[0].start,date+' 10:30');
});
test('模型不能省掉参会人或替用户扩大日期',async()=>{
    const forged=select({operation:'shift',changeText:'提前半小时'});
    for(const [text,change] of [['明天我与时澜开的会里，把开得最久的那场提前半小时。',forged],['明天上午开得最久的会议提前半小时。',forged],['明天开得最久的会议提前半小时。',select({operation:'shift',changeText:'提前四十分钟'})]]) {
        const f=session(events);const r=await f.say(text,change);
        assert.equal(r.ok,false,r.reply);assert.deepEqual(f.writes,[]);
    }
});
test('没有比较意图的独立修改不能被模型改成最长场次',async()=>{
    const f=session(events);
    const r=await f.say('把明天的讨论会提前半小时',select({operation:'shift',orderText:'讨论会',changeText:'提前半小时'}));
    assert.equal(r.ok,false,r.reply);assert.deepEqual(f.writes,[]);
});
test('关系未知时再次请求模型核对仍不修改',async()=>{
    const f=session(events),a=select({operation:'shift',participant:'同事',changeText:'推迟半小时'});
    await f.say('把明天和同事开的会里最久的一场推迟半小时。',a);
    const r=await f.say('具体叫什么我也不知道，你自己查查吧。',{action:'update_event',target:{kind:'event_query',title:'印刷评审',date},patch:{},adjustment:{kind:'shift',minutes:30}});
    assert.equal(r.ok,false,r.reply);assert.deepEqual(f.writes,[]);
});
test('模型不能拿另一位参加人的名字或另一处地点代替原条件',async()=>{
    const a=select({operation:'shift',changeText:'提前半小时',participant:'我'});
    for (const [text,chosen] of [['我明天和方冉开得最久的会议提前半小时。',a],
        ['明天在北塔开得最久的会议提前半小时。',select({operation:'shift',changeText:'提前半小时'})],
        ['明天排除北塔以后，开得最久的会议提前半小时。',select({operation:'shift',changeText:'提前半小时'})],
        ['我只查明天开得最久的会议提前半小时会怎么样。',select({operation:'shift',changeText:'提前半小时'})]]) {
        const f=session(events);const r=await f.say(text,chosen);
        assert.equal(r.ok,false,r.reply);assert.deepEqual(f.writes,[]);
    }
});
test('已核实的地点可以用于独立比较与改期',async()=>{
    const f=session(events.map((e,i)=>({...e,location:i===1?'南厅':'西厅'})));
    const r=await f.say('明天在南厅开得最久的会议提前半小时。',select({location:'南厅',operation:'shift',changeText:'提前半小时'}));
    assert.equal(r.ok,true,r.reply);assert.deepEqual(f.writes,['M2']);
});
test('微信实际模型接收的工具合同可以被 SDK 选择和验证',async()=>{
    const next=fileURLToPath(new URL('../next/',import.meta.url));
    const {createAgentDecisionClient}=await import(pathToFileURL(next+'agent/runner.mjs'));
    const {loadLegacyCore}=await import(pathToFileURL(next+'core/legacy-loader.mjs'));
    const modules=await loadLegacyCore(root);
    const client=createAgentDecisionClient({modules,calendar:{},complete:async payload=>{
        const toolName='select_calendar_compare_duration';
        const tools=payload.tools.map(t=>t.function.name);
        assert.ok(tools.includes(toolName)); assert.ok(!tools.includes('select_calendar_update_event'));
        return {id:'fixture',object:'chat.completion',model:'synthetic',choices:[{index:0,finish_reason:'tool_calls',
            message:{role:'assistant',content:null,tool_calls:[{id:'x1',type:'function',function:{name:toolName,arguments:JSON.stringify(select().selector)}}]}}]};
    }});
    const action=await client.decide({text:'帮我翻下明天的会议，看看哪场最久。',state:{},...clock});
    assert.equal(action.type,'calendar_duration_selection');
    assert.deepEqual(action.selector,select().selector);
});
test('用户要改期但模型只选了查询时，下一轮不能凭泛指改动',async()=>{
    const f=session(events);
    const first=await f.say('请把明天跟同事开的会议里最久的那场推迟半小时。',select({participant:'同事'}));
    assert.equal(first.ok,false,first.reply);
    const second=await f.say('名字我不知道，你自己确定吧。',{action:'update_event',target:{kind:'event_query',title:'印刷评审',date},patch:{},adjustment:{kind:'shift',minutes:30}});
    assert.deepEqual(f.writes,[],second.reply);
    assert.ok(f.state.snapshot().pending_duration_selection);
});
