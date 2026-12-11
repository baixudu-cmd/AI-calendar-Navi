// 用合成场次核对比较请求中的回复字段、时间条件和写入范围。
import assert from 'node:assert/strict';
import test from 'node:test';
import {durationRequest, prepareDurationSelection} from '../next/legacy/agent-api/duration-selection.js';

const clock = {now:'2028-02-20T02:00:00Z',timezone:'Asia/Shanghai'};
const plan = {order:'shortest',category:'meeting',operation:'read',orderText:'最短',dayText:'后天'};
const meeting = {id:'a',title:'片场例会',start:'2028-02-22 12:40',end:'2028-02-22 13:05'};
const other = {id:'b',title:'预留',start:'2028-02-22 09:00',end:'2028-02-22 09:15'};

// 每个选择器都必须根据本轮原文重新核对。
function parse(text, fields={}) {
    return durationRequest(text,clock,{type:'calendar_duration_selection',selector:{...plan,...fields}});
}

// 限定查询范围，禁止读取其他日期。
function fixtures(rows) {
    return {...clock,state:{update() {}},calendar:{async listEvents(query) {
        assert.deepEqual(query,{date:'2028-02-22'});
        return {ok:true,complete:true,data:rows};
    }}};
}

test('返回字段可以随问法变化，读操作只展示相应事实',async()=>{
    for (const clause of ['只看标题','麻烦说下它什么时候开始','我想知道几点散会','请告诉我结束时间']) {
        const req=parse('后天哪场会议最短？'+clause+'。',{extraConstraint:clause});
        const answer=await prepareDurationSelection(req,fixtures([meeting]));
        assert.ok(answer.ok,answer.reply);
        assert.deepEqual(answer.ids,['a']);
        assert.match(answer.reply,/片场例会/u);
        if (clause.includes('标题')) assert.doesNotMatch(answer.reply,/\d/u);
        else assert.match(answer.reply,/12:40.*13:05/u);
    }
});

test('不能删掉未核实的额外条件，也不能把筛选当成只读展示',()=>{
    for (const extraConstraint of ['只看标题里带预算的','只看还没结束的','只算在东楼的','只看名称，排除午间','还有谁去']) {
        const req=parse('后天最短的会议，'+extraConstraint,{extraConstraint});
        assert.ok(req.held,extraConstraint);
    }
});

test('分类不全时只读可报告已核实的范围，不能据此选中改期对象',async()=>{
    const question=parse('后天最短的会议是哪场？');
    const calendar=fixtures([meeting,other]);
    const answer=await prepareDurationSelection(question,calendar);
    assert.match(answer.reply,/片场例会/u);
    assert.match(answer.reply,/未分类|无法确认|没标明/u);
    assert.ok(!answer.action && !answer.ids?.length);
    const move=parse('后天最短的会议推迟五分钟',{operation:'shift',changeText:'推迟五分钟'});
    const blocked=await prepareDurationSelection(move,calendar);
    assert.ok(!blocked.action && !blocked.ok);
});

test('明确平移起止时刻时保留时长，单改某个端点时不能擅自平移',()=>{
    for (const verb of ['顺延','提前']) {
        const changeText=verb+'十八分钟';
        const fields={operation:'shift',changeText};
        const yes=parse('后天最短的会议，起止时间一起'+changeText,fields);
        assert.equal(yes.adjustment?.minutes,verb==='提前'?-18:18);
        for (const prefix of ['只把结束时间','散会时间','开始时间','别','暂不','不用','不能','不想']) {
            const no=parse('后天最短的会议，'+prefix+changeText,fields);
            assert.ok(!no?.patch && !no?.adjustment,prefix);
        }
    }
});

test('移动到原日期内新时刻需核实原话，不能吞掉另一个时间或改时长',()=>{
    const fields={operation:'reschedule',changeText:'调整到当天下午两点半',newTime:'14:30'};
    const source='后天最短的会议，调整到当天下午两点半开始';
    const request=parse(source+'，时长保持不变。',fields);
    assert.deepEqual(request.patch,{startTime:'14:30'});
    for (const suffix of ['，结束改到四点','，时长缩短','，改成一小时','，或者晚饭后']) {
        assert.ok(!parse(source+suffix,fields)?.patch,suffix);
    }
    assert.ok(!parse(source,{...fields,newTime:'02:30'})?.patch);
});
