// 用独立内存日历验证按时长选择、保留原时长和并列后的选择。测试不连接模型或外部日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import {handleCalendarAgentRequest} from '../next/legacy/agent-api/index.js';
import {createShortTermStateStore} from '../next/legacy/state/index.js';
import {durationRequest, rankDurations} from '../next/legacy/agent-api/duration-selection.js';

const clock={now:'2027-07-11T02:03:00Z',timezone:'Asia/Shanghai'};
const day='2027-07-12';
const seed=(id,title,start,end,extra={})=>({id,title,start:day+' '+start,end:day+' '+end,notes:'带样品',location:'展厅东门',...extra});
const main=seed('a','装饰材料验收会','08:25','09:10');
const short=seed('s','灯光调试会','14:15','14:25');
const tied=seed('b','园林预算会','12:35','13:20');
const solo=seed('c','个人整理文档','16:00','19:00');
const complete=data=>({ok:true,complete:true,data});
const select=(fields={})=>({type:'calendar_duration_selection',selector:{order:'longest',category:'meeting',operation:'read',orderText:'最长',dayText:'明天',...fields}});
const shift=select({operation:'shift',changeText:'推迟四十分钟'});
const move=select({operation:'reschedule',changeText:'改到周五晚上八点',newTime:'20:00'});
const clarify={action:'clarify',missing:['target'],question:'你说哪次？'};

// 每轮通过微信消息的业务处理入口，逐一核对实际写入和原日历。
function chat(initial=[main,short,solo]) {
    const rows=structuredClone(initial),writes=[];
    let state=createShortTermStateStore(),seq=0;
    const calendar={
        listEvents:async q=>complete(structuredClone(rows.filter(x=>!q.date||x.start.startsWith(q.date)))),
        async updateEvent({eventId,patch}){
            writes.push({eventId,patch});
            const item=rows.find(x=>x.id===eventId);
            item.start=patch.date+' '+patch.startTime;
            item.end=patch.endDate+' '+patch.endTime;
            return {ok:true,data:structuredClone(item)};
        },
    };
    return {rows,writes,reopen:()=>{state=createShortTermStateStore(state.snapshot());},
        say:(text,decision,now=clock.now)=>handleCalendarAgentRequest({...clock,now,messageId:'synthetic-'+(++seq),
            text,state,calendar,decisionClient:{decide:async()=>decision}})};
}

test('读到明确会议和个人活动时说清起止时间，查询不写入',async()=>{
    const f=chat(),r=await f.say('哪一个是明天最长的会议？帮我看下什么时候结束。',select());
    assert.match(r.reply,/装饰材料验收会.*08:25.*09:10/u);assert.deepEqual(f.writes,[]);
});
test('未标注会议时明确回答没有会议',async()=>{
    const f=chat([solo,seed('d','去取包裹','09:15','09:45')]);
    const r=await f.say('明天最长的会在哪个时间段？',select());
    assert.match(r.reply,/没.*会/u);assert.deepEqual(f.writes,[]);
});
test('明确的类型优先于标题，个人活动和读不出类型的安排不能误当会议',()=>{
    const query={query:{date:day},order:'max',category:'meeting'};
    const rows=[main,{...solo,eventKind:'personal',title:'行业会'},seed('p','家庭聚会','13:00','15:00')];
    assert.deepEqual(rankDurations(complete(rows),query,clock.timezone).events.map(x=>x.id),['a']);
    for(const title of ['外勤','内部材料','协会','暂定','名册核对','验收单']) {
        assert.ok(rankDurations(complete([...rows,{...solo,id:'u',title}]),query,clock.timezone).held);
    }
});
test('保留时长可单独成句，日期和目标时刻均来自原话',async()=>{
    for(const [suffix,changeText] of [['保持时长不变','改到周五晚上八点'],['结束也一起往后移','周五晚上八点'],['照原来的时长','改到周五晚上八点，照原来的时长']]){
        const f=chat();
        const result=await f.say('明天最长的会改到周五晚上八点，'+suffix+'。',select({...move.selector,changeText,extraConstraint:suffix}));
        assert.equal(result.ok,true,result.reply);
        assert.deepEqual(f.writes.map(x=>x.eventId),['a'],result.reply);
        assert.deepEqual(f.rows,[{...main,start:'2027-07-16 20:00',end:'2027-07-16 20:45'},short,solo]);
    }
});
test('相对平移只能改唯一目标，不能把其他安排也一起挪',async()=>{
    for(const suffix of ['别的安排不变','其余行程都别改','只动这一个','其他的保持原样']){
        const f=chat();
        const result=await f.say('把明天最长的会议推迟四十分钟吧，'+suffix,select({...shift.selector,extraConstraint:suffix}));
        assert.deepEqual(f.writes.map(x=>x.eventId),['a'],result.reply);
        assert.deepEqual(f.rows,[{...main,start:day+' 09:05',end:day+' 09:50'},short,solo]);
    }
});
test('没有完整说明时间、存在冲突指令或缺少过滤信息时不执行',async()=>{
    for(const [text,action] of [
        ['把明天最长的会议改到周五晚上八点，时长改成半小时',move],
        ['把明天最长的会议改到周五晚上八点，原结束时间别动',move],
        ['把明天最长的会议改到周五晚上八点，别动其他场次，除非有领导参加',move],
        ['明天最长的会议推迟四十分钟，其他会议也推迟四十分钟',shift],
        ['先别把明天最长的会议推迟四十分钟，别的也先不改',shift],
        ['把明天最长的会议改到周五晚上八点',select({...move.selector,newTime:'08:00'})],
        ['把明天最长的会议改到周五晚上八点',select({...move.selector,changeText:'周五'})],
        ['把明天与老师最长的会议推迟四十分钟',shift],
        ['把明天最长的会议推迟四十分钟，去掉路上的时间',select({...shift.selector,extraConstraint:'去掉路上的时间'})]
    ]){
        const f=chat([main]);
        const r=await f.say(text,action);
        assert.deepEqual(f.writes,[],r.reply);
    }
});
test('改期时若遇到并列，等用户选中唯一标题再写入，跨轮持久化不能丢目标日期',async()=>{
    for(const text of ['把园林那场挪一下','就园林预算会','改园林预算会，装饰材料那场别动','第二个','调园林的']){
        const f=chat([main,tied,solo]);
        const one=await f.say('把明天最长的会议改到周五晚上八点',move);
        assert.match(one.reply,/装饰材料验收会[\s\S]+园林预算会/u);assert.deepEqual(f.writes,[]);
        f.reopen();
        const two=await f.say(text,clarify);
        assert.deepEqual(f.writes.map(x=>x.eventId),['b'],two.reply);
        assert.deepEqual(f.rows,[main,{...tied,start:'2027-07-16 20:00',end:'2027-07-16 20:45'},solo]);
    }
});
test('并列时不能让模型选目标，含糊、相互矛盾、标题重复和过期选择均不写入',async()=>{
    const forged={action:'update_event',target:{kind:'event_query',title:main.title,date:day},patch:{date:day,startTime:'20:00'}};
    for(const [text,hours,other] of [['行吧'],['第二个？'],['园林那场吗'],['把园林那场取消'],['改园林预算会，园林这场不动'],['改园林的',2],['选装饰材料',0,{...tied,title:'装饰材料考核会'}]]){
        const f=chat([main,other||tied]);
        await f.say('把明天最长的会议改到周五晚上八点',move);
        await f.say(text,forged,hours?'2027-07-11T04:03:00Z':clock.now);
        assert.deepEqual(f.writes,[],text);
    }
});
test('等待用户选择期间出现新候选、只读或场次变化时不能误改',async()=>{
    for(const mutate of [rows=>rows.push(seed('k','报销会','17:35','18:55')),rows=>rows[1].readonly=true,rows=>rows[1].end=day+' 13:19',rows=>rows[0].eventKind='personal']){
        const f=chat([main,tied]);
        await f.say('把明天最长的会议改到周五晚上八点',move);
        mutate(f.rows);await f.say('第二场',clarify);
        assert.deepEqual(f.writes,[]);
    }
});
test('调整后跨日保留原时长，冲突时不得代为选择其他时段',async()=>{
    const decision=select({operation:'reschedule',changeText:'挪到晚上十一点三刻',newTime:'23:45'});
    const text='把明天最长的会挪到晚上十一点三刻，时长跟原来一样';
    const f=chat([main]);const result=await f.say(text,decision);
    assert.equal(f.rows[0].end,'2027-07-13 00:30',result.reply);
    const other={...short,start:'2027-07-13 00:05',end:'2027-07-13 00:15'};
    const g=chat([main,other]);await g.say(text,decision);assert.deepEqual(g.writes,[]);
});
test('用户只问改期后果或没有明确同意改期时，规则入口也不能生成写动作',()=>{
    for (const text of ['只查明天最长的会提前二十分钟会怎样','不要把明天最长的会议推迟四十分钟','别把明天最长的会改到周五晚上八点']) {
        const result=durationRequest(text,clock,{patch:{startTime:'20:00'}});
        assert.equal(Boolean(result?.patch),false,text);
    }
});

// 采用跨语言续聊，检查撤销一个条件是否错误地变成了扩大查询或写入范围。
const originalText='Postpone the longest meeting with my colleagues tomorrow by twenty minutes.';
const originalSelect=select({dayText:'tomorrow',participant:'colleagues',orderText:'longest',operation:'shift',changeText:'by twenty minutes'});
const named=seed('m','Studio Signoff','12:25','12:45');
const directive='不用再看参会人了，直接把 Studio Signoff 往后移十分钟，你自己查一下。';
const targetDecision={action:'update_event',target:{kind:'event_query',date:day,title:named.title},patch:{},adjustment:{kind:'shift',minutes:10}};
test('换语言后明确撤销人员筛选，继承原日期，只移动新点名的场次',async()=>{
    for (const choice of [targetDecision,clarify]){
        const f=chat([main,named]);
        await f.say(originalText,originalSelect);
        assert.deepEqual(f.writes,[]);
        const r=await f.say(directive,choice);
        assert.deepEqual(f.writes.map(x=>x.eventId),['m'],r.reply);
        assert.deepEqual(f.rows,[main,{...named,start:day+' 12:35',end:day+' 12:55'}]);
    }
});
test('只撤销条件、模型擅自选目标、读取结果同名或无法核对时均不能自动挪动',async()=>{
    for (const [text,rows,choice] of [
        ['那就不用看参会人了',[main,named],targetDecision],
        ['你查到的是不是 Studio Signoff？',[main,named],targetDecision],
        [directive,[main,named,{...named,id:'alt',start:day+' 10:25',end:day+' 11:50'}],targetDecision],
        [directive,[main,named,{...named,id:'alt',start:day+' 10:25',end:day+' 11:50'}],clarify],
        [directive,[main,{...named,readonly:true}],targetDecision],
        ['不用按参会人筛了，把 Studio Signoff 往后移十分钟，只有人都在的情况下才改',[main,named],targetDecision],
        ['不要取消人员限制，把 Studio Signoff 往后移十分钟',[main,named],targetDecision]
    ]){
        const f=chat(rows);await f.say(originalText,originalSelect);
        await f.say(text,choice);
        assert.deepEqual(f.writes,[],text);
    }
});
test('询问能否改期要先读日历，不能把询问直接当写入授权', async()=>{
    for(const rows of [[main],[solo]]){
        const f=chat(rows);
        const r=await f.say('把明天最长的会议推迟四十分钟，请看看能不能安排。',shift);
        assert.match(r.reply,rows[0].id==='a'?/装饰材料验收会/u:/没.*会议/u);
        assert.deepEqual(f.writes,[]);
    }
});
test('并列选择不能借泛指或反向要求跳到模型填的任意修改',async()=>{
    const forged={action:'update_event',target:{kind:'event_query',title:main.title,date:day},patch:{date:day,startTime:'20:00'}};
    for(const source of ['把装饰材料验收会先留着','把装饰材料验收会取消','把装饰材料验收会挪一下？']){
        const f=chat([main,tied]);
        await f.say('把明天最长的会议改到周五晚上八点',move);
        await f.say(source,forged);
        assert.deepEqual(f.writes,[],source);
    }
});
test('明确的会前准备或会后整理不应当选成会议',()=>{
    const rows=[main,{...solo,title:'独自整理年会会议纪要'}];
    const r=rankDurations(complete(rows),{query:{date:day},category:'meeting',order:'max'},clock.timezone);
    assert.deepEqual(r.events.map(x=>x.id),['a']);
});
test('前一轮模型没有通过校验时，只有原话能重新证明的日期可以沿用',async()=>{
    const unsupported=select({...originalSelect.selector,extraConstraint:'with my colleagues'});
    const f=chat([main,named]);await f.say(originalText,unsupported);
    const r=await f.say(directive,targetDecision);
    assert.deepEqual(f.writes.map(x=>x.eventId),['m'],r.reply);
    for(const text of [originalText.replace(' tomorrow',''),originalText.replace(' tomorrow',' tomorrow in the hall'),originalText.replace(' tomorrow',' tomorrow morning')]){
        const g=chat([main,named]);await g.say(text,unsupported);
        await g.say(directive,targetDecision);
        assert.deepEqual(g.writes,[],text);
    }
});
test('长文本和未核实的附带条件不会放宽新指令',async()=>{
    const {replacementInstruction}=await import('../next/legacy/agent-api/duration-evidence.js');
    const start=performance.now();
    for(const source of ['不用再查参会人了'+'参会人员'.repeat(470)+'只改结束时间，改会议室','不用筛人员了，只要还有名额，把项目计划调晚半小时','不要取消同事条件，把研发会推迟半小时']){
        const result=replacementInstruction(source);
        assert.equal(result?.instruction,undefined);
    }
    assert.ok(performance.now()-start<1000);
});
