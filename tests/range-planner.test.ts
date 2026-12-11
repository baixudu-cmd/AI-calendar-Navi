// 多日规划的确定性检查只使用合成占用；测试不调用模型、网络或任何写入接口。
import { describe, expect, it } from 'vitest';
import { planRange, type RangePlanTask } from '../src/scheduler/range-planner.js';

const monday = '2026-11-02', tuesday = '2026-11-03';
// 每个样例明确传入真实读取结果；空数组表示已读到空日历。
function input(tasks: RangePlanTask[] = [{ id: 'one', title: '准备材料', durationMinutes: 60 }]) { return { startDate: monday, endDate: tuesday, tasks, events: [] }; }

describe('多日可审阅规划', () => {
  it('保留任务信息并生成默认工作日方案，不修改输入', () => {
    const request = input([{ id: 'one', title: '准备材料', durationMinutes: 90, sourceIds: ['seed-one'], location: 'A座2208', notes: '带资料', reminderMinutes: [30, 10] }]); const before = structuredClone(request), result = planRange(request);
    expect(result.ok).toBe(true); expect(result.items[0]).toMatchObject({ taskId: 'one', date: monday, startTime: '09:00', endTime: '10:30', durationMinutes: 90, sourceIds: ['seed-one'], location: 'A座2208', notes: '带资料', reminderMinutes: [30, 10] }); expect(request).toEqual(before); expect(result.unscheduled).toEqual([]); expect(result.assumptions.join('')).toContain('确认');
  });

  it('优先级1先占用容量，排不下的低优先级任务明确列出', () => {
    const result = planRange({ ...input([{ id: 'low', title: '低优先级', durationMinutes: 120, priority: 3 }, { id: 'high', title: '高优先级', durationMinutes: 120, priority: 1 }]), endDate: monday, workEnd: '11:00', bufferMinutes: 0 });
    expect(result.items.map(item => item.taskId)).toEqual(['high']); expect(result.unscheduled).toEqual([{ taskId: 'low', title: '低优先级', reason: expect.any(String) }]);
  });

  it('新任务之间与已有忙碌日程都保留缓冲，不移动原占用', () => {
    const request = { ...input([{ id: 'a', title: '任务A', durationMinutes: 60 }, { id: 'b', title: '任务B', durationMinutes: 60 }]), events: [{ id: 'busy', title: '原会议', start: `${monday} 09:00`, end: `${monday} 10:00` }] }; const result = planRange(request);
    expect(result.items.map(item => item.startTime)).toEqual(['10:15', '11:30']); expect(request.events[0]!.start).toBe(`${monday} 09:00`);
  });

  it('全天与跨日硬占用都参与规划，busy=false不占用', () => {
    const allDay = planRange({ ...input(), events: [{ id: 'all', title: '全天', start: monday, end: tuesday }] }); expect(allDay.items[0]!.date).toBe(tuesday);
    const crossDay = planRange({ ...input(), events: [{ id: 'cross', title: '跨日', start: '2026-11-01 22:00', end: `${monday} 10:00` }, { id: 'free', title: '空闲记录', start: `${monday} 10:15`, end: `${monday} 18:00`, busy: false }] }); expect(crossDay.items[0]!.startTime).toBe('10:15');
  });

  it('截止日包含当天，同优先级先安排更早的硬截止', () => {
    const result = planRange({ ...input([{ id: 'later', title: '以后交付', durationMinutes: 60 }, { id: 'due', title: '当天截止', durationMinutes: 60, deadline: monday }]), workEnd: '10:00', bufferMinutes: 0 });
    expect(result.items.find(item => item.taskId === 'due')?.date).toBe(monday); expect(result.items.find(item => item.taskId === 'later')?.date).toBe(tuesday);
  });

  it('硬日期和下午限制不会被自行挪到其他日期或上午', () => {
    const request = input([{ id: 'hard', title: '指定下午', durationMinutes: 60, preferredDate: tuesday, preferredWindow: 'afternoon' }]); const result = planRange(request); expect(result.items[0]).toMatchObject({ date: tuesday, startTime: '12:00' });
    const blocked = planRange({ ...request, events: [{ id: 'busy', title: '占满下午', start: `${tuesday} 12:00`, end: `${tuesday} 18:00` }] }); expect(blocked.items).toEqual([]); expect(blocked.unscheduled[0]!.reason).toContain('指定');
  });

  it('长任务未允许拆分时不能跨两天拼接', () => {
    const result = planRange(input([{ id: 'long', title: '长任务', durationMinutes: 600 }])); expect(result.items).toEqual([]); expect(result.unscheduled.map(item => item.taskId)).toEqual(['long']); expect(result.unscheduled[0]!.reason).toContain('连续');
  });

  it('明确允许拆分才跨天，总时长等于原任务且每段满足最小块', () => {
    const result = planRange(input([{ id: 'split', title: '跨天材料', durationMinutes: 600, splitAllowed: true, minBlockMinutes: 30 }])); expect(result.items).toHaveLength(2); expect(result.items.reduce((sum,item) => sum + item.durationMinutes,0)).toBe(600); expect(result.items.map(item => item.date)).toEqual([monday,tuesday]); expect(result.items.every(item => item.durationMinutes >= 30)).toBe(true); expect(result.items[1]).toMatchObject({partNumber:2,partCount:2});
  });

  it('分段尾块不足最小时调整前段，不丢掉余下分钟', () => {
    const result = planRange({ ...input([{ id: 'tail', title: '尾块调整', durationMinutes: 110, splitAllowed: true, minBlockMinutes: 30 }]), endDate: monday, workEnd: '12:00', bufferMinutes: 0, events: [{ id: 'break', title: '中间占用', start: `${monday} 10:30`, end: `${monday} 11:30` }] });
    expect(result.items.map(item => item.durationMinutes)).toEqual([80,30]); expect(result.unscheduled).toEqual([]);
  });

  it('拆分任务失败时不保留半个任务，也不占用后续任务空间', () => {
    const result = planRange({ ...input([{ id: 'fails', title: '排不完', durationMinutes: 180, splitAllowed: true, priority: 1 }, { id: 'fits', title: '能排完', durationMinutes: 60 }]), endDate: monday, workEnd: '10:00', bufferMinutes: 0 });
    expect(result.items.map(item => item.taskId)).toEqual(['fits']); expect(result.unscheduled.map(item => item.taskId)).toEqual(['fails']);
  });

  it('默认跳过周末，调用方显式允许后可安排', () => {
    const request = { ...input(), startDate: '2026-11-07', endDate: '2026-11-08' }; const weekend = planRange(request); expect(weekend.items).toEqual([]); expect(weekend.unscheduled[0]!.reason).toContain('工作日'); const explicit = planRange({ ...request, weekdays: [0,6] }); expect(explicit.items[0]!.date).toBe('2026-11-07');
  });

  it('截止日与首选日期冲突或已过期时明确列出未排原因', () => {
    const result = planRange(input([{ id: 'contradiction', title: '日期矛盾', durationMinutes: 60, deadline: monday, preferredDate: tuesday }, { id: 'past', title: '已过截止', durationMinutes: 30, deadline: '2026-11-01' }])); expect(result.items).toEqual([]); expect(result.unscheduled).toHaveLength(2); expect(result.unscheduled.every(item => item.reason.includes('截止'))).toBe(true);
  });

  it('忙碌来源缺结束时间或查询结果缺失时拒绝规划，不猜空闲', () => {
    const missingEnd = planRange({ ...input(), events: [{ id: 'unknown', title: '未知结束', start: `${monday} 09:00` }] }); expect(missingEnd.ok).toBe(false); expect(missingEnd.items).toEqual([]); expect(missingEnd.unscheduled[0]!.reason).toContain('结束');
    const unread = planRange({ ...input(), events: undefined } as any); expect(unread.ok).toBe(false); expect(unread.unscheduled[0]!.reason).toContain('读取');
  });

  it('容量与非法日期受到限制，不静默丢弃任何任务', () => {
    const tooMany = input(Array.from({length:21},(_,i)=>({id:'t'+i,title:'任务'+i,durationMinutes:30}))); const capacity = planRange(tooMany); expect(capacity.ok).toBe(false); expect(capacity.unscheduled).toHaveLength(21);
    for (const range of [{startDate:'2026-02-30',endDate:'2026-03-01'},{startDate:monday,endDate:'2026-11-09'},{startDate:tuesday,endDate:monday}]) { const result = planRange({...input(),...range}); expect(result.ok).toBe(false); expect(result.items).toEqual([]); }
  });

  it('无效任务单独报告，其他合法任务仍可规划；重复编号整体拒绝', () => {
    const result = planRange(input([{id:'bad',title:'非法时长',durationMinutes:0},{id:'good',title:'合法任务',durationMinutes:30}])); expect(result.unscheduled[0]!.taskId).toBe('bad'); expect(result.items[0]!.taskId).toBe('good'); const duplicate = planRange(input([{id:'same',title:'甲',durationMinutes:30},{id:'same',title:'乙',durationMinutes:30}])); expect(duplicate.ok).toBe(false); expect(duplicate.unscheduled).toHaveLength(2);
  });

  it('可覆盖工作窗口、缓冲和步长，不把结束时间推过窗口', () => {
    const result = planRange({...input([{id:'short',title:'短任务',durationMinutes:20},{id:'next',title:'下一项',durationMinutes:20}]),endDate:monday,workStart:'09:05',workEnd:'10:10',bufferMinutes:5,stepMinutes:5}); expect(result.items.map(item=>item.startTime)).toEqual(['09:05','09:30']); expect(result.items[1]!.endTime).toBe('09:50');
  });

  it('非法空任务不会在排序中抛错，也不拖掉其他任务', () => {
    const result = planRange(input([null, {id:'valid',title:'可安排',durationMinutes:30}] as any)); expect(result.items.map(item=>item.taskId)).toEqual(['valid']); expect(result.unscheduled).toHaveLength(1); expect(result.unscheduled[0]!.reason).toContain('编号');
  });

  it.each([
    {start:'10:00',end:'10:30',buffer:0},
    {start:'09:30',end:'09:55',buffer:15},
    {start:'09:45',end:'10:01',buffer:0},
  ])('固定10点的可拆任务遇到首段占用时不晚开：%o', ({start,end,buffer}) => {
    const result=planRange({...input([{id:'fixed',title:'核合同',durationMinutes:60,startTime:'10:00',splitAllowed:true,minBlockMinutes:30}]),bufferMinutes:buffer,events:[{id:'busy',title:'原占用',start:monday+' '+start,end:monday+' '+end}]});
    expect(result.items).toHaveLength(1);expect(result.items[0]).toMatchObject({date:tuesday,startTime:'10:00',endTime:'11:00',durationMinutes:60});expect(result.unscheduled).toEqual([]);
  });

  it('固定日期的精确首段排不下时保持未排，不把尾段拼到另一天', () => {
    const result=planRange({...input([{id:'fixed',title:'核合同',durationMinutes:60,startTime:'10:00',preferredDate:monday,splitAllowed:true,minBlockMinutes:30}]),bufferMinutes:0,events:[{id:'busy',title:'原占用',start:monday+' 10:00',end:monday+' 10:30'}]});
    expect(result.items).toEqual([]);expect(result.unscheduled.map(item=>item.taskId)).toEqual(['fixed']);
  });

  it('当前时刻已过精确开始时刻时不以稍晚首段续排', () => {
    const result=planRange({...input([{id:'fixed',title:'核合同',durationMinutes:60,startTime:'10:00',splitAllowed:true,minBlockMinutes:30}]),bufferMinutes:0,notBefore:{date:monday,startTime:'10:05'}});
    expect(result.items[0]).toMatchObject({date:tuesday,startTime:'10:00',endTime:'11:00'});
  });

  it('合法首段从精确时刻开始后仍可拆分后续空档且保留总用时', () => {
    const result=planRange({...input([{id:'fixed',title:'核合同',durationMinutes:90,startTime:'10:00',preferredDate:monday,splitAllowed:true,minBlockMinutes:30}]),bufferMinutes:0,events:[{id:'busy',title:'中段占用',start:monday+' 10:30',end:monday+' 11:00'}]});
    // 精确任务的当日窗口仍遵守原时长边界，放不下就不留下半份任务。
    expect(result.items).toEqual([]);expect(result.unscheduled).toHaveLength(1);
    const twoDays=planRange({...input([{id:'fixed',title:'核合同',durationMinutes:90,startTime:'10:00',splitAllowed:true,minBlockMinutes:30}]),bufferMinutes:0,events:[{id:'busy',title:'中段占用',start:monday+' 10:30',end:monday+' 11:00'}]});
    expect(twoDays.items[0]).toMatchObject({date:monday,startTime:'10:00',durationMinutes:30});expect(twoDays.items.reduce((sum,item)=>sum+item.durationMinutes,0)).toBe(90);expect(twoDays.unscheduled).toEqual([]);
  });
});
